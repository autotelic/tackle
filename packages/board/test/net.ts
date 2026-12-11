import { createServer, type Server } from "node:net"

/**
 * A port the kernel just handed out. Bind port 0, read the assignment, close the probe.
 *
 * A random port in a fixed range can already belong to another process; the bind then fails
 * with EADDRINUSE in an unrelated test. This is still a probe-then-use window, so a caller
 * that can bind its real server on 0 should do that instead and read `boundPort`.
 */
export const freePort = async (host = "127.0.0.1"): Promise<number> => {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject)
    probe.listen(0, host, resolve)
  })
  const port = portOf(probe)
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  if (port === 0) throw new Error("port 0 was not assigned an ephemeral port")
  return port
}

/** The port a listening server was assigned, for callers that bind port 0 themselves. */
export const boundPort = (server: Server): number => portOf(server)

const portOf = (server: Server): number => {
  const address = server.address()
  return typeof address === "object" && address !== null ? address.port : 0
}
