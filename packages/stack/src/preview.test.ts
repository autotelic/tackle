import { expect, test } from "vitest"
import { parseHostPort, routeOf, routeTable, urlOfPreview } from "./preview.ts"

test("a host-port preview is a route, and the URL keeps the port", () => {
  const preview = { kind: "hostPort" as const, host: "app.shaktitrees.localhost", port: 32100 }
  expect(routeOf(preview)).toEqual({
    host: "app.shaktitrees.localhost",
    port: 32100,
    url: "https://app.shaktitrees.localhost:32100",
  })
  expect(urlOfPreview(preview)).toBe("https://app.shaktitrees.localhost:32100")
})

test("a provider URL is opaque and stays exactly as the provider gave it", () => {
  const preview = { kind: "providerUrl" as const, url: "https://8080-abc.aws-us-east-1.archil.app" }
  expect(routeOf(preview)).toEqual({
    host: "8080-abc.aws-us-east-1.archil.app",
    port: 443,
    url: "https://8080-abc.aws-us-east-1.archil.app",
  })
  expect(urlOfPreview(preview)).toBe("https://8080-abc.aws-us-east-1.archil.app")
})

test("the route table is reality: one row per workstream that has a preview", () => {
  expect(
    routeTable([
      { id: "a", preview: { kind: "hostPort", host: "h", port: 32100 } },
      { id: "b", preview: { kind: "providerUrl", url: "https://x.test" } },
    ]),
  ).toEqual([
    { id: "a", host: "h", port: 32100, url: "https://h:32100" },
    { id: "b", host: "x.test", port: 443, url: "https://x.test" },
  ])
})

test("Host parsing keeps the port and refuses nonsense", () => {
  expect(parseHostPort("app.shaktitrees.localhost:32100")).toEqual({
    host: "app.shaktitrees.localhost",
    port: 32100,
  })
  expect(parseHostPort("localhost:0")).toBeUndefined()
  expect(parseHostPort("localhost:99999")).toBeUndefined()
  expect(parseHostPort("nohost")).toBeUndefined()
  expect(parseHostPort(":32100")).toBeUndefined()
})
