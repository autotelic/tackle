import { createServer } from "node:net"
import { expect, test } from "vitest"
import { portRefuses } from "../src/factory/ports.ts"

test("the probe asks the port, not the container", async () => {
  // colima's forward can drop while docker reports healthy; the port is the only honest answer.
  const server = createServer(() => undefined)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  expect(await portRefuses({ port })).toBe(false)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  expect(await portRefuses({ port, timeoutMs: 300 })).toBe(true)
})
