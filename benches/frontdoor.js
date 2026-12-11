// The bench's one published port lives here, not in the app.
//
// The app is restarted by supervisord on every crash and on every wake from a snapshot, and
// its tsx cold boot is about 33 seconds. A front door that exits when the app is down would
// take the bench's only public port with it and turn a recoverable restart into an outage.
// The port must answer across app restarts, so this process is deliberately boring: accept,
// connect, pipe both ways, and destroy the other side when either closes.
//
// It connects upstream per client connection, not once at startup. Connections accepted
// while the app is down are refused and logged, not queued: the app may be gone for a
// while, and buffering a request until it returns would be a timeout the client never asked
// for. The listener itself never exits on upstream failure.

const net = require("node:net")

const log = (message) => console.log(`${new Date().toISOString()} frontdoor ${message}`)
const fail = (message) => console.error(`${new Date().toISOString()} frontdoor ${message}`)

const parsePort = (value, label) => {
  const port = Number.parseInt(value, 10)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`${label} must be a TCP port, got ${JSON.stringify(value)}`)
    process.exit(1)
  }
  return port
}

// Accept both "host:port" and "[v6]:port"; the default carries the port when the host is bare.
const parseUpstream = (value) => {
  const text = value.trim()
  const separator = text.lastIndexOf(":")
  if (separator <= 0) return { host: text, port: 3000 }
  const host = text.startsWith("[") ? text.slice(1, text.indexOf("]")) : text.slice(0, separator)
  return { host, port: parsePort(text.slice(separator + 1), "UPSTREAM port") }
}

const port = parsePort(process.env.PORT ?? "8080", "PORT")
const upstream = parseUpstream(process.env.UPSTREAM ?? "127.0.0.1:3000")
const upstreamLabel = `${upstream.host}:${upstream.port}`

const server = net.createServer((client) => {
  const peer = `${client.remoteAddress ?? "?"}:${client.remotePort ?? "?"}`
  const target = net.connect({ host: upstream.host, port: upstream.port })
  let open = true

  // Hold the client's bytes until the upstream connection exists. Piping before connect
  // would write into a half-open socket and lose the first request of a restart.
  client.pause()

  const close = (side, error) => {
    if (!open) return
    open = false
    if (error !== undefined) fail(`${side} ${peer}: ${error.message}`)
    client.destroy()
    target.destroy()
  }

  client.on("error", (error) => close("client", error))
  target.on("error", (error) => close(`upstream ${upstreamLabel}`, error))
  client.on("close", () => close("client"))
  target.on("close", () => close(`upstream ${upstreamLabel}`))

  target.on("connect", () => {
    if (!open) return
    client.pipe(target)
    target.pipe(client)
    client.resume()
  })
})

server.on("error", (error) => {
  // A listener that cannot bind cannot serve the port; let supervisor restart us rather
  // than pretend the bench is up.
  fail(`listen ${port}: ${error.message}`)
  process.exit(1)
})

server.listen(port, "0.0.0.0", () => {
  log(`listening on 0.0.0.0:${port} -> ${upstreamLabel}`)
})
