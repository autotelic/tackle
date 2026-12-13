import { expect, test } from "vitest"
import { parseHostPort, pickRoute, routeOf, type Route } from "./preview.ts"
import { routeForHostHeader } from "./proxy.ts"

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

test("two benches share a host and differ by port; selection uses both", () => {
  const routes: ReadonlyArray<Route> = [
    { host: "app.test", port: 32100, url: "https://app.test:32100" },
    { host: "app.test", port: 32200, url: "https://app.test:32200" },
  ]
  expect(pickRoute("app.test", 32100, routes)?.url).toBe("https://app.test:32100")
  expect(pickRoute("app.test", 32200, routes)?.url).toBe("https://app.test:32200")
  expect(pickRoute("app.test", 32300, routes)).toBeUndefined()
  expect(pickRoute("other.test", 32100, routes)).toBeUndefined()
})

test("the proxy selects by the port parsed from the Host header", () => {
  const routes: ReadonlyArray<Route> = [
    { host: "app.test", port: 32100, url: "https://app.test:32100" },
    { host: "app.test", port: 32200, url: "https://app.test:32200" },
  ]
  expect(routeForHostHeader("app.test:32100", routes)?.port).toBe(32100)
  expect(routeForHostHeader("app.test:32200", routes)?.port).toBe(32200)
  expect(routeForHostHeader("app.test", routes)).toBeUndefined()
})

test("distinct hosts on the same port stay distinct", () => {
  const routes: ReadonlyArray<Route> = [
    { host: "alpha.test", port: 32100, url: "https://alpha.test:32100" },
    { host: "beta.test", port: 32100, url: "https://beta.test:32100" },
  ]
  expect(pickRoute("alpha.test", 32100, routes)?.host).toBe("alpha.test")
  expect(pickRoute("beta.test", 32100, routes)?.host).toBe("beta.test")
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
