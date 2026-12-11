import { expect, test } from "vitest"
import {
  dnsmasqConfig,
  launchdPlist,
  previewDnsResponse,
  servePreviewDns,
  splitDnsInstructions,
  wildcardAddress,
} from "./dns.ts"

const input = { domain: "shaktitrees.localhost", address: "100.94.87.92" }

test("the resolver answers one wildcard and nothing else", () => {
  const config = dnsmasqConfig(input)
  expect(config).toContain("address=/.shaktitrees.localhost/100.94.87.92")
  expect(config).toContain("port=53")
  expect(config).toContain("no-resolv")
  expect(wildcardAddress(input)).toBe("address=/.shaktitrees.localhost/100.94.87.92")
})

test("the instructions name the split-DNS admin step, not a global resolver", () => {
  const text = splitDnsInstructions(input)
  expect(text).toContain("Split DNS")
  expect(text).toContain("domain:     shaktitrees.localhost")
  expect(text).toContain("never as a global resolver")
  expect(text).toContain("tailscale cert")
})

const query = (name: string, type = 1): Uint8Array => {
  const labels = name
    .split(".")
    .flatMap((label) => [label.length, ...Array.from(label, (char) => char.charCodeAt(0))])
  const out = new Uint8Array(12 + labels.length + 1 + 4)
  out[0] = 0x12
  out[1] = 0x34
  out[2] = 1 // RD
  out[5] = 1 // one question
  out.set(labels, 12)
  out[12 + labels.length] = 0
  const at = 12 + labels.length + 1
  out[at + 1] = type
  out[at + 3] = 1
  return out
}

test("the built-in resolver answers the domain and every name under it", () => {
  const answer = previewDnsResponse(query("app.shaktitrees.localhost"), input)
  expect(answer).toBeDefined()
  const bytes = answer!
  expect(bytes[3]! & 0x0f).toBe(0) // NOERROR
  expect((bytes[6]! << 8) | bytes[7]!).toBe(1) // one answer
  expect([...bytes.subarray(bytes.length - 4)]).toEqual([100, 94, 87, 92])
  expect(previewDnsResponse(query("shaktitrees.localhost"), input)).toBeDefined()
  expect(previewDnsResponse(query("app.auth.shaktitrees.localhost"), input)).toBeDefined()
})

test("the built-in resolver refuses a name outside the domain", () => {
  const answer = previewDnsResponse(query("evil.example"), input)
  expect(answer).toBeDefined()
  expect(answer![3]! & 0x0f).toBe(3) // NXDOMAIN
})

test("a live UDP query gets the address", async () => {
  const { Resolver } = await import("node:dns/promises")
  const server = await servePreviewDns({ ...input, port: 0, listen: "127.0.0.1" })
  try {
    const resolver = new Resolver()
    resolver.setServers(["127.0.0.1:" + String(server.port)])
    expect(await resolver.resolve4("app.shaktitrees.localhost")).toEqual(["100.94.87.92"])
    await expect(resolver.resolve4("app.example")).rejects.toThrow()
  } finally {
    await server.close()
  }
})

test("the launch daemon binds the tailnet address and is kept alive", () => {
  const plist = launchdPlist({
    ...input,
    node: "/usr/local/bin/node",
    program: "/opt/stack/bin/stack.js",
  })
  expect(plist).toContain("<string>dev.factory.preview-dns</string>")
  expect(plist).toContain("<string>--address</string>")
  expect(plist).toContain("<string>100.94.87.92</string>")
  expect(plist).toContain("<key>KeepAlive</key>")
})
