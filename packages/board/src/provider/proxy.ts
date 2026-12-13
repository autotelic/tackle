import { createServer, request } from "node:https"
import { parseHostPort, pickRoute, type Route } from "./preview.ts"

/**
 * The machine's preview proxy.
 *
 * It terminates TLS for the app's domain, looks the Host up in the ledger's route table, and
 * forwards to the bench's front door on 127.0.0.1. Host (including its port) is preserved
 * byte for byte: the app rebuilds OAuth URLs from it, and a missing port is an invalid redirect.
 */
export interface ProxyOptions {
  readonly port: number
  readonly host?: string | undefined
  readonly key: string
  readonly cert: string
  /** The ledger's live routes; re-read per request so a stopped bench stops resolving. */
  readonly routes: () => ReadonlyArray<Route>
  readonly log?: (line: string) => void
}

export interface ProxyHandle {
  readonly close: () => Promise<void>
}

/**
 * Select a route from the exact Host header.
 *
 * The port is part of the identity, not decoration: two benches share the app's domain and differ
 * by the port the reader dialled, and the app rebuilds OAuth URLs from the same header.
 */
export const routeForHostHeader = (
  hostHeader: string,
  routes: ReadonlyArray<Route>,
): Route | undefined => {
  const parsed = parseHostPort(hostHeader)
  // A Host without a port is an ordinary HTTPS request on 443.
  return pickRoute(parsed?.host ?? hostHeader, parsed?.port ?? 443, routes)
}

export const startProxy = (options: ProxyOptions): ProxyHandle => {
  const log = options.log ?? (() => {})
  const server = createServer({ key: options.key, cert: options.cert }, (incoming, outgoing) => {
    const hostHeader = String(incoming.headers.host ?? "")
    const parsed = parseHostPort(hostHeader)
    const host = parsed?.host ?? hostHeader
    const port = parsed?.port ?? 443
    const route = routeForHostHeader(hostHeader, options.routes())
    if (route === undefined) {
      outgoing.writeHead(502, { "content-type": "application/json" })
      outgoing.end(JSON.stringify({ error: "no bench for host", host, port }))
      return
    }
    log(new Date().toISOString() + " " + hostHeader + " -> 127.0.0.1:" + route.port)
    const upstream = request(
      {
        host: "127.0.0.1",
        port: route.port,
        method: incoming.method,
        path: incoming.url,
        headers: { ...incoming.headers, host: hostHeader },
        rejectUnauthorized: false,
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(outgoing)
      },
    )
    upstream.on("error", (error) => {
      if (!outgoing.headersSent) outgoing.writeHead(502, { "content-type": "text/plain" })
      outgoing.end("upstream error: " + error.message)
    })
    incoming.pipe(upstream)
  })
  server.on("error", (error) => log("proxy: " + error.message))
  server.listen(options.port, options.host ?? "0.0.0.0")
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
      }),
  }
}
