import type { Preview } from "./spec.ts"

/** A workstream's preview as a routable host and port, or the provider's own URL. */
export interface Route {
  readonly host: string
  readonly port: number
  readonly url: string
}

const urlOf = (route: { readonly host: string; readonly port: number }): string =>
  "https://" + route.host + ":" + route.port

/**
 * The route a preview needs. A hosted provider already gives a URL; a local bench gives a host
 * port that the machine's proxy publishes. Both end as an opaque URL to everything above.
 */
export const routeOf = (preview: Preview): Route | undefined => {
  if (preview.kind === "providerUrl")
    return {
      host: new URL(preview.url).host,
      port: Number(new URL(preview.url).port || 443),
      url: preview.url,
    }
  return { host: preview.host, port: preview.port, url: urlOf(preview) }
}

export const urlOfPreview = (preview: Preview): string =>
  preview.kind === "providerUrl" ? preview.url : urlOf(preview)

/** The ledger's preview rows, as the proxy's route table. Reality, not the declaration. */
export const routeTable = (
  rows: ReadonlyArray<{ readonly id: string; readonly preview: Preview }>,
): ReadonlyArray<Route & { readonly id: string }> =>
  rows.flatMap((row) => {
    const route = routeOf(row.preview)
    return route === undefined ? [] : [{ ...route, id: row.id }]
  })

/** `host:port`, for a proxy that must preserve the Host header exactly. */
export const parseHostPort = (
  value: string,
): { readonly host: string; readonly port: number } | undefined => {
  const index = value.lastIndexOf(":")
  if (index <= 0) return undefined
  const port = Number(value.slice(index + 1))
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  return { host: value.slice(0, index), port }
}

/** The proxy's lookup. Exact host only; the app owns its subdomains, the ledger its hosts. */
export const pickRoute = (host: string, routes: ReadonlyArray<Route>): Route | undefined =>
  routes.find((route) => route.host === host)
