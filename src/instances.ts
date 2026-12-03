// One tunnel, assembled: the config manager, the core, the proxy port and the admin port, started
// in that order. `tunnel serve` starts one, startTunnel() starts one, and each named instance of
// either is one more of them in the same process (named-instances).
//
// An instance is asked for by name (Instances.want): a whole tunnel, with ports, rules, state and a
// request log of its own, its settings and rules a copy of the server's as they are when it is
// made, and the server's CA object, data directory and proxy host. One a device is pointed at, so
// that several devices tested side by side each have a network of their own.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import type { InstanceOf, InstanceRow } from './admin.ts'
import { type AdminServer, startAdminServer } from './app.ts'
import { CertificateAuthority } from './certs.ts'
import { Paths, TunnelConfigManager } from './config.ts'
import { TunnelCore } from './core.ts'
import { reasonOf, repr, UserError } from './errors.ts'
import { isJsonObject, parseJson } from './json.ts'
import { getLogger } from './log.ts'
import type { TunnelConfig } from './models.ts'
import { ProxyServer } from './proxy.ts'
import { safeSegment } from './recordings.ts'
import type { UpstreamRoutes } from './upstream-route.ts'

const log = getLogger('instances')

/** What one tunnel is made of, both ports listening */
export interface Started {
  manager: TunnelConfigManager
  core: TunnelCore
  ca: CertificateAuthority
  proxy: ProxyServer
  admin: AdminServer
}

/** A port that start() could not listen on, which, and what stopped it, as it came: Node's error
 *  (EADDRINUSE and the like), or the CA that could not be loaded. What had started is closed again */
export class StartFailed extends Error {
  override readonly name = 'StartFailed'
  readonly port: 'proxy' | 'admin'
  override readonly cause: unknown

  constructor(port: 'proxy' | 'admin', cause: unknown) {
    super(`the ${port} port did not start: ${String(cause)}`)
    this.port = port
    this.cause = cause
  }
}

/** startOne's ports, and what an instance shares with its server or is told of it */
export interface StartOneOptions {
  proxyHost: string
  proxyPort: number
  adminPort: number
  /** The server's, which an instance signs with: else one of its own, from paths */
  ca?: CertificateAuthority
  /** The server's, which know every proxy port of the process: else routes of its own */
  routes?: UpstreamRoutes
  /** The settings and the rules to start from, in place of config.json's */
  config?: TunnelConfig
  /** The instances a server opens, which its admin API hands out */
  instances?: Instances
  /** What an instance is, which its health says */
  instance?: InstanceOf
  /** Neither port, nor a connection to either, holds the process open: the library's */
  unref?: boolean
}

/**
 * Both ports, the proxy port first: health then answers only once both listen, so that a caller
 * waiting on health never catches the tunnel without its proxy. The proxy's start() makes the CA
 * when there is none to load, and the admin port's makes sure of it again.
 */
export async function startOne(paths: Paths, options: StartOneOptions): Promise<Started> {
  const manager = new TunnelConfigManager(paths)
  if (options.config !== undefined) manager.updateConfig(options.config)
  const core = new TunnelCore(manager, { routes: options.routes })
  const ca = options.ca ?? new CertificateAuthority(manager.paths)
  const proxy = new ProxyServer(core, manager, ca, {
    host: options.proxyHost,
    port: options.proxyPort,
  })
  try {
    await proxy.start()
  } catch (error) {
    await core.close()
    throw new StartFailed('proxy', error)
  }
  let admin: AdminServer
  try {
    admin = await startAdminServer(
      {
        manager,
        core,
        ca,
        proxy: () => proxy.describe(),
        instances: options.instances,
        instance: options.instance,
      },
      { port: options.adminPort },
    )
  } catch (error) {
    await proxy.close()
    await core.close()
    throw new StartFailed('admin', error)
  }
  if (options.unref === true) {
    proxy.unref()
    admin.server.unref()
    admin.server.on('connection', (socket: Socket) => socket.unref())
  }
  return { manager, core, ca, proxy, admin }
}

/** A name an instance can have, which is a directory's: letters, digits, dot, dash and underscore,
 *  as a session's; nothing blank, `.` or `..` */
function instanceName(name: string): string {
  if (name === '' || safeSegment(name) !== name) {
    throw new UserError(
      `${repr(name)} is not an instance name; an instance is a directory, so letters, digits, ` +
        'dot, dash and underscore are what it can hold',
    )
  }
  return name
}

/** The settings and the rules as they are, a copy of its own, deep: recording off, which an
 *  instance never starts with, as two recording into one session overwrite each other's files */
function copyOf(config: TunnelConfig): TunnelConfig {
  // What config.json holds, read back as it is read: an integer past 2^53 stays one
  const copy = parseJson(JSON.stringify(config)) as unknown as TunnelConfig
  return { ...copy, recording: { ...copy.recording, active: false } }
}

/** What the instances share with their server, once it listens */
interface Server {
  started: Started
  adminUrl: string
  unref: boolean
}

/** instances.json: each instance's two ports, by its name, so that a device pointed at one keeps
 *  reaching it after its server starts again */
type Records = Record<string, { proxy_port: number; admin_port: number }>

/** An instance instances.json names that did not start, and why */
interface Failed {
  error: string
}

/**
 * The instances of one server, by name: made when first asked for, found after, and started again
 * on their ports as the server starts again (restore). Calls go one at a time, so that two asking
 * for one name at once get one instance.
 */
export class Instances {
  readonly #running = new Map<string, Started>()
  readonly #failed = new Map<string, Failed>()
  #server: Server | null = null
  /** The call before this one, which this one waits for */
  #turn: Promise<unknown> = Promise.resolve()
  /** close()'s promise, from its first call on: none is made from then on */
  #closing: Promise<void> | null = null

  /** The server they are instances of, once both its ports listen: unref, the library's */
  attach(started: Started, { unref }: { unref: boolean }): void {
    this.#server = { started, adminUrl: `http://127.0.0.1:${started.admin.port}`, unref }
  }

  /** How many there are, those that did not start among them */
  get count(): number {
    return this.#running.size + this.#failed.size
  }

  /** Each one, by name: one that did not start with no ports, and why */
  list(): (InstanceRow | (Failed & { name: string; admin_url: null; proxy: null }))[] {
    const running = [...this.#running].map(([name, one]) => row(name, one))
    const failed = [...this.#failed].map(([name, { error }]) => ({
      name,
      admin_url: null,
      proxy: null,
      error,
    }))
    return [...running, ...failed].sort((a, b) => (a.name < b.name ? -1 : 1))
  }

  /** The instance with this name, made from the server's settings and rules where there is none
   *  yet, on two ports the system picks. sync makes one there is the same as the server again:
   *  its settings and rules replaced whole by a copy of the server's, recording off, and its
   *  scripts' state and replay's places cleared, as a test case that starts over clears them. Its
   *  request log is left as it is. One instances.json names that did not start is tried again */
  want(name: string, { sync }: { sync: boolean }): Promise<InstanceRow & { created: boolean }> {
    const checked = instanceName(name)
    return this.#inTurn(async () => {
      if (this.#closing !== null)
        throw new UserError('the tunnel is stopping: it opens no instances')
      const there = this.#running.get(checked)
      if (there !== undefined) {
        if (sync) this.#sync(there)
        return { ...row(checked, there), created: false }
      }
      const records = this.#read()
      const recorded = records[checked]
      if (recorded === undefined) {
        const other = this.#sameButCase(checked, records)
        if (other !== undefined) throw new UserError(butForCase(checked, other))
      }
      const one = await this.#start(checked, recorded)
      // One started from its record, which did not start with the server, is as it was
      if (sync) this.#sync(one)
      this.#failed.delete(checked)
      this.#running.set(checked, one)
      this.#write({ ...records, [checked]: portsOf(one) })
      return { ...row(checked, one), created: recorded === undefined }
    })
  }

  /** Each instance instances.json names, started on its ports, as the server starts: one whose
   *  port another program took meanwhile on another, which the record is given, with a warning;
   *  one that does not start at all is listed with why, and the others start all the same */
  restore(): Promise<void> {
    return this.#inTurn(async () => {
      let records: Records
      try {
        records = this.#read()
      } catch (error) {
        // The server starts all the same, with no instance
        log.warning((error as Error).message)
        return
      }
      for (const name of Object.keys(records).sort()) {
        try {
          // Of two a hand gave instances.json, the second by sort, the first's directory
          const other = this.#sameButCase(instanceName(name), {})
          if (other !== undefined) throw new UserError(butForCase(name, other))
          const one = await this.#start(name, records[name])
          this.#running.set(name, one)
          records[name] = portsOf(one)
        } catch (error) {
          const why = error instanceof StartFailed ? error.cause : error
          const said = why instanceof Error ? why.message : String(why)
          this.#failed.set(name, { error: said })
          log.warning(`instance ${name} did not start: ${said}`)
        }
      }
      // A server that has had none writes none
      if (Object.keys(records).length > 0) this.#write(records)
    })
  }

  /** Stops the instance with this name and forgets it: its ports, its record and its directories
   *  go. False where there is none. One that did not start goes by any name, one that no instance
   *  can have among them, which a hand gave instances.json */
  remove(name: string): Promise<boolean> {
    return this.#inTurn(async () => {
      const { [name]: _gone, ...records } = this.#read()
      const one = this.#running.get(name)
      if (one === undefined && !this.#failed.has(name)) {
        // A name no instance can have is a 400, not a 404
        instanceName(name)
        return false
      }
      if (one !== undefined) {
        await one.proxy.close()
        await one.admin.close()
      }
      this.#running.delete(name)
      this.#failed.delete(name)
      this.#write(records)
      // One that no instance can have has no directories, whatever its path would name; one that
      // did not start for another's name but for case, that one's
      if (safeSegment(name) === name && this.#sameButCase(name, records) === undefined) {
        const { config_dir, state_dir } = this.#pathsOf(name)
        for (const directory of new Set([config_dir, state_dir])) {
          rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
        }
      }
      return true
    })
  }

  /** Stops every instance, each as its server stops: the proxy port, then the admin port, which
   *  closes the core. After the calls under way, and before the server's own ports: the instances
   *  stop with their server, and leave nothing listening. Every call returns the first call's
   *  promise */
  close(): Promise<void> {
    this.#closing ??= this.#inTurn(async () => {
      await Promise.all(
        [...this.#running.values()].map(async ({ proxy, admin }) => {
          await proxy.close()
          await admin.close()
        }),
      )
    })
    return this.#closing
  }

  /** Each call after the one before it, whatever that one came to */
  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turn.then(work)
    this.#turn = turn.catch(() => {})
    return turn
  }

  /** One the same as the server again: its settings and rules a copy of the server's, recording
   *  off, its scripts' state and replay's places cleared */
  #sync(one: Started): void {
    one.manager.updateConfig(copyOf(this.#serverOf().started.manager.getConfig()))
    one.core.resetState()
  }

  #serverOf(): Server {
    if (this.#server === null) throw new Error('the instances have no server yet')
    return this.#server
  }

  /** Another instance there is, running, not started or recorded, whose name is this one but for
   *  case: its directory is this one's where case is not told apart, as on macOS and Windows */
  #sameButCase(name: string, records: Records): string | undefined {
    const lower = name.toLowerCase()
    const names = [...this.#running.keys(), ...this.#failed.keys(), ...Object.keys(records)]
    return names.find((other) => other !== name && other.toLowerCase() === lower)
  }

  /** <config_dir>/instances.json, beside the server's config.json: which instances there are is
   *  configuration, which a state directory wiped leaves */
  #recordsFile(): string {
    return join(this.#serverOf().started.manager.paths.config_dir, 'instances.json')
  }

  /** instances.json, none where there is none. One that cannot be read is thrown, and never
   *  written over: what a hand left there is fixed, not lost. An object with no prototype, so that
   *  a name of one, constructor or __proto__, is an instance's as any other */
  #read(): Records {
    const file = this.#recordsFile()
    const records = Object.create(null) as Records
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return records
      throw unreadable(file, error)
    }
    try {
      const read = JSON.parse(text) as unknown
      if (isJsonObject(read)) return Object.assign(records, read)
      throw new Error('it does not hold a JSON object')
    } catch (error) {
      throw unreadable(file, error)
    }
  }

  /** instances.json, written whole to a file beside it, then renamed over it: never half */
  #write(records: Records): void {
    const file = this.#recordsFile()
    const sorted = Object.fromEntries(Object.entries(records).sort(([a], [b]) => (a < b ? -1 : 1)))
    const next = `${file}.${process.pid}.tmp`
    writeFileSync(next, `${JSON.stringify(sorted, null, 2)}\n`)
    renameSync(next, file)
  }

  /** An instance's directories: its config and its state under the server's, its data and its CA
   *  the server's */
  #pathsOf(name: string): Paths {
    const { config_dir, state_dir, data_dir, ca_dir } = this.#serverOf().started.manager.paths
    return new Paths({
      config_dir: join(config_dir, 'instances', name),
      state_dir: join(state_dir, 'instances', name),
      data_dir,
      ca_dir,
    })
  }

  /**
   * An instance started: on the ports recorded for it, with the config it has, or else a new one,
   * in directories cleared of whatever an instance of that name left there, from a copy of the
   * server's settings and rules, on two ports the system picks. A recorded port that is taken is
   * given up for one the system picks, with a warning that names both.
   */
  async #start(name: string, recorded: Records[string] | undefined): Promise<Started> {
    const server = this.#serverOf()
    const { manager, ca, core, proxy } = server.started
    const paths = this.#pathsOf(name)
    // One recorded whose config.json is gone, a new one as to its settings and rules
    const fresh = recorded === undefined || !existsSync(paths.configFile)
    if (recorded === undefined) {
      for (const directory of new Set([paths.config_dir, paths.state_dir])) {
        rmSync(directory, { recursive: true, force: true, maxRetries: 3 })
      }
    }
    const ports = { proxy: recorded?.proxy_port ?? 0, admin: recorded?.admin_port ?? 0 }
    for (;;) {
      try {
        const one = await startOne(paths, {
          proxyHost: proxy.host,
          proxyPort: ports.proxy,
          adminPort: ports.admin,
          ca,
          routes: core.routes,
          ...(fresh && { config: copyOf(manager.getConfig()) }),
          instance: { name, parent: server.adminUrl },
          unref: server.unref,
        })
        const now = portsOf(one)
        for (const [port, was, is] of [
          ['proxy', recorded?.proxy_port, now.proxy_port],
          ['admin', recorded?.admin_port, now.admin_port],
        ] as const) {
          if (was !== undefined && was !== is) {
            log.warning(
              `instance ${name}: its ${port} port ${was} is taken, so it listens on ${is}`,
            )
          }
        }
        return one
      } catch (error) {
        // A port another program has now: the system picks another, once
        const taken =
          error instanceof StartFailed &&
          (error.cause as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE' &&
          ports[error.port] !== 0
        if (!taken) throw error
        ports[(error as StartFailed).port] = 0
      }
    }
  }
}

/** instances.json that could not be read, and what that holds back */
function unreadable(file: string, error: unknown): UserError {
  return new UserError(
    `Could not read ${file}: ${reasonOf(error)}. Until it can be, no instance starts with the ` +
      'server, and none is made or removed: it is not written over',
  )
}

/** Why a name that is another's but for case is not one */
function butForCase(name: string, other: string): string {
  return (
    `${repr(name)} is the instance ${repr(other)} but for case: an instance is a directory, and ` +
    `macOS and Windows take the two for one. Ask for ${repr(other)}, or for a name of its own`
  )
}

/** An instance as GET /instances lists it */
function row(name: string, { proxy, admin }: Started): InstanceRow {
  return { name, admin_url: `http://127.0.0.1:${admin.port}`, proxy: proxy.describe() }
}

/** The two ports an instance listens on, as instances.json keeps them */
function portsOf({ proxy, admin }: Started): Records[string] {
  return { proxy_port: proxy.port, admin_port: admin.port }
}
