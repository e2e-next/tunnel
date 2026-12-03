// One tunnel, assembled: the config manager, the core, the proxy port and the admin port, started
// in that order. `tunnel serve` starts one, startTunnel() starts one, and each named instance of
// either is one more of them in the same process (named-instances).
//
// An instance is asked for by name (Instances.want): a whole tunnel, with ports, rules, state and a
// request log of its own, its settings and rules a copy of the server's as they are when it is
// made, and the server's CA object, data directory and proxy host. One a device is pointed at, so
// that several devices tested side by side each have a network of their own.
import { join } from 'node:path'
import type { Socket } from 'node:net'
import type { InstanceOf, InstanceRow } from './admin.ts'
import { type AdminServer, startAdminServer } from './app.ts'
import { CertificateAuthority } from './certs.ts'
import { Paths, TunnelConfigManager } from './config.ts'
import { TunnelCore } from './core.ts'
import { repr, UserError } from './errors.ts'
import { parseJson } from './json.ts'
import type { TunnelConfig } from './models.ts'
import { ProxyServer } from './proxy.ts'
import { safeSegment } from './recordings.ts'
import type { UpstreamRoutes } from './upstream-route.ts'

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

/**
 * The instances of one server, by name: made when first asked for, found after. Calls go one at a
 * time, so that two asking for one name at once get one instance.
 */
export class Instances {
  readonly #running = new Map<string, Started>()
  #server: Server | null = null
  /** The call before this one, which this one waits for */
  #turn: Promise<unknown> = Promise.resolve()
  /** close()'s promise, from its first call on: none is made from then on */
  #closing: Promise<void> | null = null

  /** The server they are instances of, once both its ports listen: unref, the library's */
  attach(started: Started, { unref }: { unref: boolean }): void {
    this.#server = { started, adminUrl: `http://127.0.0.1:${started.admin.port}`, unref }
  }

  /** How many there are */
  get count(): number {
    return this.#running.size
  }

  /** Each one, by name */
  list(): InstanceRow[] {
    return [...this.#running]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, one]) => row(name, one))
  }

  /** The instance with this name, made from the server's settings and rules where there is none
   *  yet. sync makes one there is the same as the server again: its settings and rules replaced
   *  whole by a copy of the server's, recording off, and its scripts' state and replay's places
   *  cleared, as a test case that starts over clears them. Its request log is left as it is */
  want(name: string, { sync }: { sync: boolean }): Promise<InstanceRow & { created: boolean }> {
    const checked = instanceName(name)
    return this.#inTurn(async () => {
      if (this.#closing !== null)
        throw new UserError('the tunnel is stopping: it opens no instances')
      const there = this.#running.get(checked)
      if (there !== undefined) {
        if (sync) {
          there.manager.updateConfig(copyOf(this.#serverOf().started.manager.getConfig()))
          there.core.resetState()
        }
        return { ...row(checked, there), created: false }
      }
      const one = await this.#start(checked)
      this.#running.set(checked, one)
      return { ...row(checked, one), created: true }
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

  #serverOf(): Server {
    if (this.#server === null) throw new Error('the instances have no server yet')
    return this.#server
  }

  async #start(name: string): Promise<Started> {
    const server = this.#serverOf()
    const { manager, ca, core, proxy } = server.started
    const { config_dir, state_dir, data_dir, ca_dir } = manager.paths
    const paths = new Paths({
      config_dir: join(config_dir, 'instances', name),
      state_dir: join(state_dir, 'instances', name),
      data_dir,
      ca_dir,
    })
    return startOne(paths, {
      proxyHost: proxy.host,
      proxyPort: 0,
      adminPort: 0,
      ca,
      routes: core.routes,
      config: copyOf(manager.getConfig()),
      instance: { name, parent: server.adminUrl },
      unref: server.unref,
    })
  }
}

/** An instance as GET /instances lists it */
function row(name: string, { proxy, admin }: Started): InstanceRow {
  return { name, admin_url: `http://127.0.0.1:${admin.port}`, proxy: proxy.describe() }
}
