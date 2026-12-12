/**
 * The host the control repo runs on.
 *
 * Machine facts — the tailnet name, the app's domain, the preview port, the factory home — are
 * resolved in one place so a project module never invents them. `FACTORY_ADDRESS` wins over the
 * Tailscale read because a machine without the CLI installed can still be addressed explicitly.
 */

import { machine, tailnetAddress, type MacbookProps } from "@autotelic/board/provider"

export const host = machine({
  host: "macbook-pro-2",
  domain: "shaktitrees.localhost",
  proxyPort: 32080,
})

const address = process.env["FACTORY_ADDRESS"] ?? tailnetAddress()
if (address === undefined)
  throw new Error(
    "shop: no Tailscale IPv4; install Tailscale or set FACTORY_ADDRESS to the machine's 100.x address",
  )

/** The `Macbook` resource's props: the same host facts, plus the operator's TLS material. */
export const macbook: MacbookProps = {
  id: host.host,
  host: host.host,
  domain: host.domain,
  proxyPort: host.proxyPort,
  address,
  // `mkcert` is the operator's tool; the resource refuses a missing pair rather than minting one.
  cert: "~/.factory/tls/preview.crt",
  key: "~/.factory/tls/preview.key",
  home: host.home,
}

export { address }
