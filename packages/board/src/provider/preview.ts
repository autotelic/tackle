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

/**
 * The proxy's lookup. Exact host and port: two benches on one machine share the app's domain and
 * differ by their published port, so a host-only lookup routes both to whichever row came first.
 */
export const pickRoute = (
  host: string,
  port: number,
  routes: ReadonlyArray<Route>,
): Route | undefined => routes.find((route) => route.host === host && route.port === port)
