// Named instances (named-instances): a tunnel, started as startTunnel() starts one, opens instances
// of itself by name over its admin API, each a whole tunnel with its own ports, rules, state and
// request log, its settings and rules copied from the server's, and the server's CA and recordings.
// These tests go through the admin API and the proxy ports, as a caller in another process does.
//
// Every tunnel here listens on 127.0.0.1, on ports the system picks, and is stopped once its test
// is over. One CA is made for the whole file, but where a test resets one.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CertificateAuthority } from '../src/certs.ts'
import { Paths } from '../src/config.ts'
import { type StartOptions, startTunnel, type Tunnel } from '../src/index.ts'
import { Instances, startOne } from '../src/instances.ts'
import { type JsonObject } from '../src/json.ts'
import { buildTools } from '../src/mcp.ts'
import { cliRunner } from './support/cli.ts'
import { captureLogs } from './support/logs.ts'
import { connectTunnel, viaProxy } from './support/proxy-client.ts'
import { tmpDir } from './support/tmp.ts'

const CA_DIR = join(process.env.TUNNEL_CONFIG_DIR!, 'instances-ca')
mkdirSync(CA_DIR)
new CertificateAuthority(Paths.inOneDirectory(CA_DIR)).ensure()

const FEED = 'GET:api.example.test/v1/feed'
const FEED_URL = 'http://api.example.test/v1/feed'

/** A tunnel on 127.0.0.1, stopped once the test is over, answering from the recordings */
async function start(t: TestContext, options: StartOptions = {}): Promise<Tunnel> {
  const tunnel = await startTunnel({ proxyHost: '127.0.0.1', caDir: CA_DIR, ...options })
  t.after(() => tunnel.stop())
  await tunnel.setConfig({ default_mode: 'replay' })
  return tunnel
}

/** One call of an admin API: its status and its JSON */
async function admin(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${base}/__admin__${path}`, {
    method,
    ...(body !== undefined && {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  return { status: response.status, json: await response.json() }
}

interface Instance {
  name: string
  admin_url: string
  proxy: { host: string; port: number; lan_ips: string[] }
  created: boolean
}

/** POST /instances on the server: the instance, made or found */
async function instance(server: Tunnel, name: string, sync?: boolean): Promise<Instance> {
  const body = sync === undefined ? { name } : { name, sync }
  const { status, json } = await admin(server.adminUrl, 'POST', '/instances', body)
  assert.equal(status, 200, JSON.stringify(json))
  return json as Instance
}

/** The keys of the requests a tunnel logged, oldest first */
async function logged(base: string): Promise<string[]> {
  const { json } = await admin(base, 'GET', '/requests?each=1')
  return (json.requests as { key: string }[]).map(({ key }) => key)
}

/** The ports an instance listens on, as instances.json keeps them */
const portsOf = ({ proxy, admin_url }: Instance) => ({
  proxy_port: proxy.port,
  admin_port: Number(new URL(admin_url).port),
})

/** instances.json in a server's config directory */
const recordsIn = (configDir: string): unknown =>
  JSON.parse(readFileSync(join(configDir, 'instances.json'), 'utf8'))

test('an instance is asked for by name: again, it is the same, on the same ports; a name that is no directory name is 400', async (t) => {
  const server = await start(t)

  const a = await instance(server, 'a')
  assert.equal(a.name, 'a')
  assert.equal(a.created, true)
  assert.match(a.admin_url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(a.proxy.host, '127.0.0.1')
  assert.notEqual(a.proxy.port, server.proxyPort)
  assert.notEqual(a.admin_url, server.adminUrl)
  const again = await instance(server, 'a')
  assert.deepEqual(again, { ...a, created: false })
  const listed = await admin(server.adminUrl, 'GET', '/instances')
  assert.deepEqual(listed, {
    status: 200,
    json: { instances: [{ name: 'a', admin_url: a.admin_url, proxy: a.proxy }] },
  })

  for (const name of ['', '.', '..', 'a/b', 'é', ' a', 'a b']) {
    const { status, json } = await admin(server.adminUrl, 'POST', '/instances', { name })
    assert.equal(status, 400, name)
    assert.match(json.detail, /is not an instance name/, name)
  }
  // A name is required, and nothing but the name and sync is taken
  assert.equal((await admin(server.adminUrl, 'POST', '/instances', {})).status, 422)
  const extra = { name: 'b', port: 9 }
  assert.equal((await admin(server.adminUrl, 'POST', '/instances', extra)).status, 422)
  assert.equal((await admin(server.adminUrl, 'GET', '/instances')).json.instances.length, 1)
})

// a and A are one directory on macOS and Windows: the second would clear the first's and share it
test('a name that is one there is but for case is a 400 naming that one, which it leaves as it was', async (t) => {
  const configDir = tmpDir(t)
  const server = await start(t, { configDir })
  const a = await instance(server, 'a')
  await admin(a.admin_url, 'PATCH', '/mocks', { key: FEED, mode: 'json', json_response: { a: 1 } })

  const { status, json } = await admin(server.adminUrl, 'POST', '/instances', { name: 'A' })

  assert.equal(status, 400)
  assert.match(json.detail, /^'A' is the instance 'a' but for case: /)
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).json(), { a: 1 })
  assert.ok(existsSync(join(configDir, 'instances', 'a', 'config.json')))
  const { json: listed } = await admin(server.adminUrl, 'GET', '/instances')
  assert.deepEqual(
    listed.instances.map(({ name }: Instance) => name),
    ['a'],
  )
  assert.deepEqual(recordsIn(configDir), { a: portsOf(a) })
  await server.stop()

  // Two a hand gave instances.json: the second by sort does not start, and goes without taking
  // the first's directory along
  writeFileSync(join(configDir, 'instances.json'), JSON.stringify({ A: portsOf(a), a: portsOf(a) }))
  const again = await start(t, { configDir })
  const [first, second] = (await admin(again.adminUrl, 'GET', '/instances')).json.instances
  assert.equal(first.name, 'A')
  assert.equal(first.proxy.port, a.proxy.port)
  assert.equal(second.name, 'a')
  assert.match(second.error, /^'a' is the instance 'A' but for case: /)
  assert.equal((await admin(again.adminUrl, 'DELETE', '/instances/a')).status, 200)
  assert.ok(existsSync(join(configDir, 'instances', 'A')))
  assert.deepEqual(recordsIn(configDir), { A: portsOf(a) })
  await again.stop()
})

test("a name an object has of its own, constructor or __proto__, is an instance's as any other, made and started again", async (t) => {
  const configDir = tmpDir(t)
  const server = await start(t, { configDir })
  const names = ['__proto__', 'constructor', 'toString']
  for (const name of names) {
    const one = await instance(server, name)
    assert.equal(one.created, true, name)
    assert.equal((await admin(one.admin_url, 'GET', '/config')).json.default_mode, 'replay', name)
  }
  assert.deepEqual(Object.keys(recordsIn(configDir) as object), names)
  await server.stop()

  const again = await start(t, { configDir })
  const { json } = await admin(again.adminUrl, 'GET', '/instances')
  assert.deepEqual(
    json.instances.map(({ name, admin_url }: Instance) => [name, admin_url !== null]),
    names.map((name) => [name, true]),
  )
  assert.deepEqual(Object.keys(recordsIn(configDir) as object), names)
  await again.stop()
})

test('an instance is a whole tunnel, kept apart: its rules answer what comes through its own proxy port alone, which its own log alone has; its state resets alone; its mode and session are its own', async (t) => {
  const server = await start(t)
  const a = await instance(server, 'a')
  const b = await instance(server, 'b')
  const rule = (from: string) => ({ key: FEED, mode: 'json', json_response: { from } })
  assert.equal((await admin(a.admin_url, 'PATCH', '/mocks', rule('a'))).status, 200)
  assert.equal((await admin(b.admin_url, 'PATCH', '/mocks', rule('b'))).status, 200)

  const viaA = await viaProxy(a.proxy.port, 'GET', FEED_URL)
  const viaB = await viaProxy(b.proxy.port, 'GET', FEED_URL)
  const viaServer = await viaProxy(server.proxyPort, 'GET', FEED_URL)
  assert.deepEqual(viaA.json(), { from: 'a' })
  assert.deepEqual(viaB.json(), { from: 'b' })
  assert.notEqual(viaServer.status, 200)
  assert.deepEqual(await logged(a.admin_url), [FEED])
  assert.deepEqual(await logged(b.admin_url), [FEED])
  assert.deepEqual(await logged(server.adminUrl), [FEED])
  assert.equal((await admin(a.admin_url, 'GET', '/requests?each=1')).json.requests.length, 1)

  // A script's ctx.state, on each: a's reset leaves b's count where it was
  const COUNT = 'GET:api.example.test/v1/count'
  const counter = {
    key: COUNT,
    mode: 'script',
    script:
      'function handler(ctx) {\n  ctx.state.n = (ctx.state.n ?? 0) + 1\n  return { n: ctx.state.n }\n}\n',
  }
  for (const each of [a, b]) await admin(each.admin_url, 'PATCH', '/mocks', counter)
  const count = async (port: number) =>
    (await viaProxy(port, 'GET', 'http://api.example.test/v1/count')).json()
  await count(a.proxy.port)
  await count(b.proxy.port)
  assert.equal((await admin(a.admin_url, 'POST', '/state/reset')).status, 200)
  assert.deepEqual(await count(a.proxy.port), { n: 1 })
  assert.deepEqual(await count(b.proxy.port), { n: 2 })

  await admin(a.admin_url, 'PATCH', '/config', { default_mode: 'passthrough', session: 'one' })
  const config = async (base: string) => (await admin(base, 'GET', '/config')).json
  assert.deepEqual(
    [await config(a.admin_url), await config(b.admin_url)].map(({ default_mode, session }) => [
      default_mode,
      session,
    ]),
    [
      ['passthrough', 'one'],
      ['replay', 'default'],
    ],
  )

  // Its admin port serves the panel, as the server's does
  const panel = await fetch(`${a.admin_url}/`)
  assert.equal(panel.status, 200)
  assert.match(await panel.text(), /<title>tunnel<\/title>/)
})

test("an instance replays a sequence from a place of its own, which its state/reset and sync start over, the server's left where it was", async (t) => {
  const server = await start(t)
  for (const from of ['first', 'second']) {
    await server.setRule({ key: FEED, mode: 'json', json_response: { from } })
    await server.check('GET', FEED_URL)
  }
  await server.importRecordings([await server.getRequest(1), await server.getRequest(2)])
  await server.setRule({ key: FEED, mode: 'replay', replay_strategy: 'sequence' })
  const a = await instance(server, 'a')
  const feed = async (port: number) =>
    ((await viaProxy(port, 'GET', FEED_URL)).json() as { from: string }).from

  assert.deepEqual([await feed(a.proxy.port), await feed(a.proxy.port)], ['first', 'second'])
  assert.equal((await admin(a.admin_url, 'POST', '/state/reset')).status, 200)
  assert.deepEqual([await feed(a.proxy.port), await feed(a.proxy.port)], ['first', 'second'])
  await instance(server, 'a', true)
  assert.equal(await feed(a.proxy.port), 'first')
  assert.equal(await feed(server.proxyPort), 'first')
})

test('an instance asked for once its server is stopping is refused: it opens none from then on', async (t) => {
  const ca = new CertificateAuthority(Paths.inOneDirectory(CA_DIR))
  const options = { proxyHost: '127.0.0.1', proxyPort: 0, adminPort: 0, ca, unref: true }
  const started = await startOne(Paths.inOneDirectory(tmpDir(t)), options)
  t.after(async () => {
    await started.proxy.close()
    await started.admin.close()
  })
  const instances = new Instances()
  instances.attach(started, { unref: true })

  await instances.close()

  await assert.rejects(instances.want('a', { sync: false }), {
    message: 'the tunnel is stopping: it opens no instances',
  })
  assert.deepEqual(instances.list(), [])
})

test("an instance starts with the server's settings and rules as they are when it is made, every one of them, but recording, which is off, the server's going on", async (t) => {
  const server = await start(t)
  await server.setConfig({
    ssl_proxying: { enabled: true, include: ['api.example.test'], exclude: [] },
    allow_clients: ['127.0.0.1'],
    redact_headers: ['x-secret'],
    max_requests_history: 50,
    auto_record_requests: false,
    replay_marker: false,
    session: 'account-1',
  })
  await server.setRule({ key: FEED, mode: 'json', json_response: { from: 'the server' } })
  await server.startRecording()

  const a = await instance(server, 'a')
  const theirs = (await admin(server.adminUrl, 'GET', '/config')).json
  const its = (await admin(a.admin_url, 'GET', '/config')).json
  assert.deepEqual(its, { ...theirs, recording: { active: false } })
  assert.equal(theirs.recording.active, true)
  assert.deepEqual(
    (await admin(a.admin_url, 'GET', '/mocks')).json,
    (await admin(server.adminUrl, 'GET', '/mocks')).json,
  )
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).json(), { from: 'the server' })

  // A copy: what changes on either afterwards is that one's alone
  await server.setRule({ key: FEED, mode: 'json', json_response: { from: 'later' } })
  await admin(a.admin_url, 'PATCH', '/config', { redact_headers: ['x-other'] })
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).json(), { from: 'the server' })
  assert.deepEqual((await server.getConfig()).redact_headers, ['x-secret'])
})

test("sync makes an instance the same as the server again, whole: its own rules gone, its scripts' state cleared, its recording off, its request log as it was; without sync it is left as it is", async (t) => {
  const server = await start(t)
  const COUNT = 'GET:api.example.test/v1/count'
  const OWN = 'GET:api.example.test/v1/own'
  const script =
    'function handler(ctx) {\n  ctx.state.n = (ctx.state.n ?? 0) + 1\n  return { n: ctx.state.n }\n}\n'
  await server.setRule({ key: COUNT, mode: 'script', script })
  await server.setRule({ key: FEED, mode: 'json', json_response: { from: 'before' } })
  const a = await instance(server, 'a')
  await admin(a.admin_url, 'PATCH', '/mocks', { key: OWN, mode: 'json', json_response: {} })
  const count = async () =>
    (await viaProxy(a.proxy.port, 'GET', 'http://api.example.test/v1/count')).json()
  await count()
  await count()
  await admin(a.admin_url, 'POST', '/record/start')
  await server.setRule({ key: FEED, mode: 'json', json_response: { from: 'after' } })
  await server.decrypt('api.example.test')
  const feed = async () => (await viaProxy(a.proxy.port, 'GET', FEED_URL)).json()

  // Asked for again without sync: as it was
  await instance(server, 'a')
  assert.deepEqual(await feed(), { from: 'before' })
  const rules = async (base: string) => (await admin(base, 'GET', '/mocks')).json
  assert.notDeepEqual(await rules(a.admin_url), await rules(server.adminUrl))

  const synced = await instance(server, 'a', true)
  assert.equal(synced.created, false)
  assert.equal(synced.admin_url, a.admin_url)
  assert.deepEqual(await rules(a.admin_url), await rules(server.adminUrl))
  const config = async (base: string) => (await admin(base, 'GET', '/config')).json
  assert.deepEqual(await config(a.admin_url), await config(server.adminUrl))
  assert.equal((await config(a.admin_url)).recording.active, false)
  const { json: log } = await admin(a.admin_url, 'GET', '/requests?each=1')
  assert.deepEqual([log.requests.length, log.last_seq], [3, 3])
  assert.deepEqual(await count(), { n: 1 })
  assert.deepEqual(await feed(), { from: 'after' })
  const sync = { name: 'a', sync: 'maybe' }
  assert.equal((await admin(server.adminUrl, 'POST', '/instances', sync)).status, 422)
})

test("an instance signs with the server's CA, a reset one included, and replays the server's recordings", async (t) => {
  const server = await start(t, { caDir: tmpDir(t) })
  const a = await instance(server, 'a')
  const health = async (base: string) => (await admin(base, 'GET', '/health')).json
  const before = await health(server.adminUrl)
  assert.equal((await health(a.admin_url)).ca_fingerprint, before.ca_fingerprint)
  assert.equal((await health(a.admin_url)).data_dir, before.data_dir)

  assert.equal((await admin(server.adminUrl, 'POST', '/ca/reset')).status, 200)
  const after = (await health(server.adminUrl)).ca_fingerprint
  assert.notEqual(after, before.ca_fingerprint)
  assert.equal((await health(a.admin_url)).ca_fingerprint, after)

  // A recording the server holds, which a, made before the server had any rule, replays
  await server.setRule({ key: FEED, mode: 'json', json_response: { from: 'the recording' } })
  await server.check('GET', FEED_URL)
  await server.importRecordings([await server.getRequest(1)])
  const replayed = await viaProxy(a.proxy.port, 'GET', FEED_URL)
  assert.equal(replayed.status, 200)
  assert.deepEqual(replayed.json(), { from: 'the recording' })
})

test("an instance opens no instances of its own, and says whose it is in its health; the server's health counts its instances", async (t) => {
  const server = await start(t)
  const a = await instance(server, 'a')

  for (const [method, body] of [
    ['GET', undefined],
    ['POST', { name: 'b' }],
  ] as const) {
    const { status, json } = await admin(a.admin_url, method, '/instances', body)
    assert.equal(status, 400)
    assert.equal(
      json.detail,
      `this is instance a of the tunnel at ${server.adminUrl}, which opens the instances: an instance opens none of its own`,
    )
  }
  const health = async (base: string) => (await admin(base, 'GET', '/health')).json
  const { instance: its, instances: count } = await health(a.admin_url)
  assert.deepEqual({ its, count }, { its: { name: 'a', parent: server.adminUrl }, count: 0 })
  const theirs = await health(server.adminUrl)
  assert.deepEqual([theirs.instance, theirs.instances], [null, 1])
})

// The system proxy pointing at the server's port, as a Mac's does for an iOS simulator: what an
// instance passes through goes straight out, and not back in through the server's port, where the
// server's rules would answer it and the server's log keep it
test("what an instance passes through does not come back through the server's proxy port, which the system proxy names", async (t) => {
  const server = await start(t)
  const a = await instance(server, 'a')
  await admin(a.admin_url, 'PATCH', '/config', { default_mode: 'passthrough' })
  const previous = process.env.HTTP_PROXY
  process.env.HTTP_PROXY = `http://127.0.0.1:${server.proxyPort}`
  t.after(() => {
    if (previous === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = previous
  })

  await viaProxy(a.proxy.port, 'GET', 'http://api.example.invalid/v1/feed')

  assert.deepEqual(await logged(a.admin_url), ['GET:api.example.invalid/v1/feed'])
  assert.deepEqual(await logged(server.adminUrl), [])
})

/** That nothing listens on 127.0.0.1:<port>: a connection to it is refused */
async function refused(port: number): Promise<void> {
  const socket = connect(port, '127.0.0.1')
  const outcome = await new Promise<string | undefined>((resolve) => {
    socket.once('connect', () => resolve('connected'))
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code))
  })
  socket.destroy()
  assert.equal(outcome, 'ECONNREFUSED', `something listens on 127.0.0.1:${port}`)
}

test("the server's stop() stops its instances, both ports of each", async (t) => {
  const server = await start(t)
  const a = await instance(server, 'a')
  const b = await instance(server, 'b')

  await server.stop()

  for (const each of [a, b]) {
    await refused(each.proxy.port)
    await refused(Number(new URL(each.admin_url).port))
  }
})

test('a server started again on its config directory has each instance it had back, on its two ports, with its rules, without being asked', async (t) => {
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  const a = await instance(first, 'a')
  const b = await instance(first, 'b')
  await admin(a.admin_url, 'PATCH', '/mocks', { key: FEED, mode: 'json', json_response: { a: 1 } })
  assert.deepEqual(recordsIn(configDir), { a: portsOf(a), b: portsOf(b) })
  await first.stop()

  const second = await start(t, { configDir })
  const { json } = await admin(second.adminUrl, 'GET', '/instances')
  assert.deepEqual(
    json.instances.map(({ name, admin_url, proxy }: Instance) => [name, admin_url, proxy.port]),
    [a, b].map(({ name, admin_url, proxy }) => [name, admin_url, proxy.port]),
  )
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).json(), { a: 1 })
  assert.equal((await instance(second, 'a')).created, false)
  assert.equal((await admin(a.admin_url, 'GET', '/health')).json.instance.parent, second.adminUrl)
  await second.stop()
})

test('an instance whose port another program took meanwhile listens on another, which instances.json is given, with a warning that names both', async (t) => {
  const logs = captureLogs(t)
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  const a = await instance(first, 'a')
  await first.stop()
  const taken = createServer()
  taken.listen(a.proxy.port, '127.0.0.1')
  await once(taken, 'listening')
  t.after(() => new Promise<void>((resolve) => taken.close(() => resolve())))

  const second = await start(t, { configDir })

  const [moved] = (await admin(second.adminUrl, 'GET', '/instances')).json.instances as Instance[]
  assert.notEqual(moved!.proxy.port, a.proxy.port)
  assert.equal(moved!.admin_url, a.admin_url)
  assert.deepEqual(recordsIn(configDir), { a: portsOf(moved!) })
  assert.match(
    logs.text(),
    new RegExp(
      `WARNING:tunnel\.instances:instance a: its proxy port ${a.proxy.port} is taken, so it listens on ${moved!.proxy.port}`,
    ),
  )
  await second.stop()
})

test('DELETE /instances/{name} stops the instance, forgets its ports and removes its directory; one there is not is a 404', async (t) => {
  const configDir = tmpDir(t)
  const server = await start(t, { configDir })
  const a = await instance(server, 'a')
  const b = await instance(server, 'b')
  assert.ok(existsSync(join(configDir, 'instances', 'a', 'config.json')))

  const deleted = await admin(server.adminUrl, 'DELETE', '/instances/a')

  assert.deepEqual(deleted, { status: 200, json: { deleted: 'a' } })
  await refused(a.proxy.port)
  await refused(Number(new URL(a.admin_url).port))
  assert.equal(existsSync(join(configDir, 'instances', 'a')), false)
  assert.deepEqual(recordsIn(configDir), { b: portsOf(b) })
  const names = (await admin(server.adminUrl, 'GET', '/instances')).json.instances
  assert.deepEqual(
    names.map(({ name }: Instance) => name),
    ['b'],
  )
  assert.deepEqual(await admin(server.adminUrl, 'DELETE', '/instances/a'), {
    status: 404,
    json: { detail: 'No instance named a' },
  })
  assert.equal((await admin(server.adminUrl, 'DELETE', '/instances/a%20b')).status, 400)
  assert.equal((await admin(b.admin_url, 'DELETE', '/instances/b')).status, 400)
  // Made again, it starts afresh
  assert.equal((await instance(server, 'a')).created, true)
  await server.stop()
})

test('an instance instances.json names that cannot start is listed with why, and the server and the others run as ever', async (t) => {
  const logs = captureLogs(t)
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  const a = await instance(first, 'a')
  await instance(first, 'b')
  await first.stop()
  // Where b's directory goes, a file: its config cannot be made
  const b = join(configDir, 'instances', 'b')
  rmSync(b, { recursive: true })
  writeFileSync(b, '')

  const second = await start(t, { configDir })

  const { json } = await admin(second.adminUrl, 'GET', '/instances')
  assert.equal(json.instances.length, 2)
  assert.equal(json.instances[0].admin_url, a.admin_url)
  const [, failed] = json.instances
  assert.deepEqual([failed.name, failed.admin_url, failed.proxy], ['b', null, null])
  assert.match(failed.error, /EEXIST|ENOTDIR/)
  assert.match(logs.text(), /WARNING:tunnel\.instances:instance b did not start: /)
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).status, 404)
  assert.equal((await admin(second.adminUrl, 'GET', '/health')).json.status, 'ok')
  await second.stop()
})

test("one that did not start, asked for with sync once it can, is the server's again; one whose config.json is gone starts from the server's", async (t) => {
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  const b = await instance(first, 'b')
  const c = await instance(first, 'c')
  const OWN = 'GET:api.example.test/v1/own'
  await admin(b.admin_url, 'PATCH', '/mocks', { key: OWN, mode: 'json', json_response: {} })
  await first.stop()
  // b's directory set aside, a file where it goes: b does not start. c's config.json gone
  const directory = join(configDir, 'instances', 'b')
  renameSync(directory, `${directory}.aside`)
  writeFileSync(directory, '')
  rmSync(join(configDir, 'instances', 'c', 'config.json'))

  const second = await start(t, { configDir })
  await second.setRule({ key: FEED, mode: 'json', json_response: { from: 'server' } })
  const rules = async (base: string) => (await admin(base, 'GET', '/mocks')).json
  const config = async (base: string) => (await admin(base, 'GET', '/config')).json
  const { default_mode } = await config(c.admin_url)
  assert.equal(default_mode, 'replay')
  rmSync(directory)
  renameSync(`${directory}.aside`, directory)

  const synced = await instance(second, 'b', true)

  assert.equal(synced.admin_url, b.admin_url)
  assert.deepEqual(await rules(b.admin_url), await rules(second.adminUrl))
  assert.deepEqual(await config(b.admin_url), await config(second.adminUrl))
  await second.stop()
})

test(
  'startTunnel that cannot write instances.json as it starts its instances rejects, and leaves nothing listening',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async (t) => {
    const configDir = tmpDir(t)
    const first = await start(t, { configDir })
    const a = await instance(first, 'a')
    const ports = { proxyPort: first.proxyPort, adminPort: Number(new URL(first.adminUrl).port) }
    await first.stop()

    chmodSync(configDir, 0o555)
    try {
      await assert.rejects(
        startTunnel({ proxyHost: '127.0.0.1', caDir: CA_DIR, configDir, ...ports }),
        {
          code: 'EACCES',
        },
      )
    } finally {
      chmodSync(configDir, 0o755)
    }

    for (const port of [...Object.values(ports), ...Object.values(portsOf(a))]) await refused(port)
  },
)

test('a name no instance can have, which a hand gave instances.json, is listed as not started, and DELETE removes it', async (t) => {
  const configDir = tmpDir(t)
  writeFileSync(
    join(configDir, 'instances.json'),
    JSON.stringify({ 'a b': { proxy_port: 0, admin_port: 0 } }),
  )
  const server = await start(t, { configDir })
  const [listed] = (await admin(server.adminUrl, 'GET', '/instances')).json.instances
  assert.equal(listed.name, 'a b')
  assert.match(listed.error, /is not an instance name/)

  const deleted = await admin(server.adminUrl, 'DELETE', '/instances/a%20b')

  assert.deepEqual(deleted, { status: 200, json: { deleted: 'a b' } })
  assert.deepEqual((await admin(server.adminUrl, 'GET', '/instances')).json.instances, [])
  assert.deepEqual(recordsIn(configDir), {})
  assert.equal((await admin(server.adminUrl, 'DELETE', '/instances/a%20b')).status, 400)
})

test('an instances.json that cannot be read is left as it is: the server starts with no instance, and none is made or removed until it can be read', async (t) => {
  const logs = captureLogs(t)
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  const a = await instance(first, 'a')
  await admin(a.admin_url, 'PATCH', '/mocks', { key: FEED, mode: 'json', json_response: { a: 1 } })
  await first.stop()
  // A comma too many, as a hand leaves one
  const file = join(configDir, 'instances.json')
  const broken = readFileSync(file, 'utf8').replace(/}\n$/, '},\n')
  writeFileSync(file, broken)

  const second = await start(t, { configDir })

  assert.deepEqual((await admin(second.adminUrl, 'GET', '/instances')).json.instances, [])
  const said = `Could not read ${file}: `
  assert.ok(logs.text().includes(`WARNING:tunnel.instances:${said}`), logs.text())
  for (const [method, path, body] of [
    ['POST', '/instances', { name: 'a' }],
    ['DELETE', '/instances/a', undefined],
  ] as const) {
    const { status, json } = await admin(second.adminUrl, method, path, body)
    assert.equal(status, 400, method)
    assert.ok(json.detail.startsWith(said), json.detail)
  }
  assert.equal(readFileSync(file, 'utf8'), broken)
  assert.ok(existsSync(join(configDir, 'instances', 'a', 'config.json')))
  await second.stop()
})

test('an instance made afresh starts with no request log, not the one a directory of its name was left holding; a server that has none writes no instances.json', async (t) => {
  const configDir = tmpDir(t)
  const first = await start(t, { configDir })
  assert.equal(existsSync(join(configDir, 'instances.json')), false)
  const c = await instance(first, 'c')
  await viaProxy(c.proxy.port, 'GET', FEED_URL)
  await first.stop()
  // Its record gone, its directories left
  writeFileSync(join(configDir, 'instances.json'), '{}')

  const second = await start(t, { configDir })
  const again = await instance(second, 'c')

  assert.equal(again.created, true)
  const { json } = await admin(again.admin_url, 'GET', '/requests')
  assert.deepEqual([json.requests, json.last_seq], [[], 0])
  await second.stop()
})

test('tunnel instances lists, makes and removes them, and ls names them at its top', async (t) => {
  const server = await start(t)
  const cli = cliRunner({ fetch, cwd: tmpDir(t), base: server.adminUrl })
  const out = async (...argv: string[]) => {
    assert.equal(await cli.run(...argv), 0, argv.join(' '))
    return cli.takeOutput().out
  }

  assert.equal(await out('instances'), '(no instance: `tunnel instances add NAME` makes one)\n')
  const made = await out('instances', 'add', 'a')
  const [a] = (await admin(server.adminUrl, 'GET', '/instances')).json.instances as Instance[]
  const line = `a  admin ${a!.admin_url}  proxy 127.0.0.1:${a!.proxy.port}`
  assert.equal(made, `Made instance ${line}\n`)
  assert.equal(await out('instances', 'add', 'a'), `Found instance ${line}\n`)
  assert.equal(await out('instances', 'add', 'a', '--sync'), `Synced instance ${line}\n`)
  assert.equal(await out('instances'), `${line}\n`)
  assert.deepEqual(JSON.parse(await out('instances', '--json')), { instances: [a] })
  const ls = (await out('ls')).split('\n')
  assert.match(ls[0]!, /^config: /)
  assert.equal(ls[1], `instance ${line}`)

  assert.equal(await out('instances', 'rm', 'a'), 'Removed instance a\n')
  assert.equal(await cli.run('instances', 'rm', 'a'), 1)
  assert.equal(cli.takeOutput().err, 'error: the server answered 404: No instance named a\n')
  // An instance opens none of its own, and says whose it is
  await out('instances', 'add', 'b')
  const [b] = (await admin(server.adminUrl, 'GET', '/instances')).json.instances as Instance[]
  assert.equal(await cli.run('--base', b!.admin_url, 'instances'), 1)
  assert.match(
    cli.takeOutput().err,
    /^error: the server answered 400: this is instance b of the tunnel at http/,
  )
})

test('--instance NAME is that instance in place of the server; a name it has not is an error naming those it has', async (t) => {
  const server = await start(t)
  const cli = cliRunner({ fetch, cwd: tmpDir(t), base: server.adminUrl })
  const a = await instance(server, 'a')

  assert.equal(
    await cli.run('--instance', 'a', 'set', 'GET', 'api.example.test/v1/feed', '-d', '{}'),
    0,
  )
  cli.takeOutput()
  const keys = async (base: string) =>
    ((await admin(base, 'GET', '/mocks')).json.mocks as { key: string }[]).map(({ key }) => key)
  assert.deepEqual(await keys(a.admin_url), [FEED])
  assert.deepEqual(await keys(server.adminUrl), [])
  // After the subcommand as well, as --base is
  assert.equal(await cli.run('ls', '--instance', 'a', '--json'), 0)
  assert.deepEqual(
    (JSON.parse(cli.takeOutput().out).mocks as { key: string }[]).map(({ key }) => key),
    [FEED],
  )

  assert.equal(await cli.run('--instance', 'b', 'ls'), 1)
  assert.equal(
    cli.takeOutput().err,
    `error: the tunnel at ${server.adminUrl} has no instance named b (it has a)\n`,
  )
})

test("MCP's instance acts on that instance in place of the server, and its instances tool lists, makes and removes them", async (t) => {
  const server = await start(t)
  const { deps } = cliRunner({ fetch, cwd: tmpDir(t) })
  const tools = new Map(buildTools(() => server.adminUrl, deps).map((tool) => [tool.name, tool]))
  const run = (name: string, args: JsonObject) => tools.get(name)!.run(args) as Promise<any>

  assert.deepEqual(await run('instances', { action: 'list' }), { instances: [] })
  const a = (await run('instances', { action: 'add', name: 'a' })) as Instance
  assert.equal(a.created, true)

  await run('set_mock', {
    instance: 'a',
    method: 'GET',
    path: 'api.example.test/v1/feed',
    json_response: { from: 'a' },
  })
  const keys = async (args: JsonObject) =>
    ((await run('list_mocks', args)).mocks as { key: string }[]).map(({ key }) => key)
  assert.deepEqual(await keys({ instance: 'a' }), [FEED])
  assert.deepEqual(await keys({}), [])
  // A device on a's proxy port is answered by a's rule, which a's log alone has, and waits see
  assert.deepEqual((await viaProxy(a.proxy.port, 'GET', FEED_URL)).json(), { from: 'a' })
  const waited = await run('wait_for_request', {
    instance: 'a',
    method: 'GET',
    path: 'api.example.test/v1/feed',
    timeout: 5,
  })
  assert.equal(waited.timed_out, false)
  assert.deepEqual(await logged(server.adminUrl), [])
  // status says which it is talking to
  assert.deepEqual((await run('status', { instance: 'a' })).instance, {
    name: 'a',
    parent: server.adminUrl,
  })
  assert.equal((await run('status', {})).instances, 1)

  await assert.rejects(run('list_mocks', { instance: 'b' }), {
    message: `the tunnel at ${server.adminUrl} has no instance named b (it has a)`,
  })
  await assert.rejects(run('instances', { action: 'nope' }), {
    message: "action is one of list, add and remove, not 'nope'",
  })
  assert.deepEqual(await run('instances', { action: 'remove', name: 'a' }), { deleted: 'a' })
  assert.deepEqual((await run('instances', { action: 'list' })).instances, [])
})

test("the server's ca/reset in the middle of an instance's handshakes leaves both signing with the new CA, the same one", async (t) => {
  const caDir = tmpDir(t)
  const server = await start(t, { caDir })
  await server.decrypt('api.example.test')
  await server.setRule({ key: FEED, mode: 'json', json_response: { ok: 1 } })
  const a = await instance(server, 'a')
  const pem = () => readFileSync(join(caDir, 'ca.pem'))
  const before = pem()

  // Twenty handshakes on a, and the reset on the server before they are through. Each signed
  // with the CA it found, old or new: what they come to is not the point, what follows is
  const handshakes = Array.from({ length: 20 }, () =>
    connectTunnel(a.proxy.port, 'api.example.test', 443, before),
  )
  assert.equal((await admin(server.adminUrl, 'POST', '/ca/reset')).status, 200)
  for (const settled of await Promise.allSettled(handshakes)) {
    if (settled.status === 'fulfilled') settled.value.destroy()
  }

  const after = pem()
  assert.notDeepEqual(after, before)
  for (const one of [server.proxyPort, a.proxy.port]) {
    const answer = await viaProxy(one, 'GET', 'https://api.example.test/v1/feed', { caPem: after })
    assert.deepEqual([answer.status, answer.json()], [200, { ok: 1 }])
  }
  const health = async (base: string) => (await admin(base, 'GET', '/health')).json
  assert.equal(
    (await health(a.admin_url)).ca_fingerprint,
    (await health(server.adminUrl)).ca_fingerprint,
  )
})
