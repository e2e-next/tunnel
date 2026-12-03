// One tunnel, assembled: the config manager, the core, the proxy port and the admin port, started
// in that order. `tunnel serve` starts one, startTunnel() starts one, and each named instance of
// either is one more of them in the same process (named-instances).
import { type AdminServer, startAdminServer } from './app.ts'
import { CertificateAuthority } from './certs.ts'
import { type Paths, TunnelConfigManager } from './config.ts'
import { TunnelCore } from './core.ts'
import { ProxyServer } from './proxy.ts'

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

/**
 * Both ports, the proxy port first: health then answers only once both listen, so that a caller
 * waiting on health never catches the tunnel without its proxy. The proxy's start() makes the CA
 * when there is none to load, and the admin port's makes sure of it again.
 */
export async function startOne(
  paths: Paths,
  options: { proxyHost: string; proxyPort: number; adminPort: number },
): Promise<Started> {
  const manager = new TunnelConfigManager(paths)
  const core = new TunnelCore(manager)
  const ca = new CertificateAuthority(manager.paths)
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
  try {
    const admin = await startAdminServer(
      { manager, core, ca, proxy: () => proxy.describe() },
      { port: options.adminPort },
    )
    return { manager, core, ca, proxy, admin }
  } catch (error) {
    await proxy.close()
    await core.close()
    throw new StartFailed('admin', error)
  }
}
