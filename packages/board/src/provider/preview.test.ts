import { expect, test } from "vitest"
import { parseHostPort, routeOf } from "./preview.ts"

test("a host-port preview is a route, and the URL keeps the port", () => {
  const preview = { kind: "hostPort" as const, host: "app.shaktitrees.localhost", port: 32100 }
  expect(routeOf(preview)).toEqual({
    host: "app.shaktitrees.localhost",
    port: 32100,
    url: "https://app.shaktitrees.localhost:32100",
  })
})

test("a provider URL is opaque and stays exactly as the provider gave it", () => {
  const preview = { kind: "providerUrl" as const, url: "https://8080-abc.aws-us-east-1.archil.app" }
  expect(routeOf(preview)).toEqual({
    host: "8080-abc.aws-us-east-1.archil.app",
    port: 443,
    url: "https://8080-abc.aws-us-east-1.archil.app",
  })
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
