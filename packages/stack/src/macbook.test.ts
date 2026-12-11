import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import {
  dnsPlistFile,
  ensureMacbook,
  observeMacbook,
  proxyPlistFile,
  stopMacbook,
  type HostCommandResult,
  type HostRunner,
  type MacbookProps,
} from "./macbook.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect))

interface Fake {
  runner: HostRunner
  readonly calls: Array<ReadonlyArray<string>>
  loaded: boolean
  dnsLoaded: boolean
}

const fake = (): Fake => {
  const state: Fake = {
    calls: [],
    loaded: false,
    dnsLoaded: false,
    runner: async () => ({ code: 0, stdout: "", stderr: "" }),
  }
  const calls = state.calls
  const runner: HostRunner = async (argv) => {
    calls.push([...argv])
    const verb = argv[1]
    if (verb === "print") {
      const target = argv[2] ?? ""
      if (target.startsWith("system/")) return result(state.dnsLoaded)
      return result(state.loaded)
    }
    if (verb === "bootstrap") {
      state.loaded = true
      return result(true)
    }
    if (verb === "bootout") {
      state.loaded = false
      return result(true)
    }
    return result(true)
  }
  state.runner = runner
  return state
}

const result = (ok: boolean): HostCommandResult => ({
  code: ok ? 0 : 1,
  stdout: "",
  stderr: ok ? "" : "not found",
})

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "stack-macbook-"))
  const cert = join(root, "preview.crt")
  const key = join(root, "preview.key")
  writeFileSync(cert, "cert")
  writeFileSync(key, "key")
  const props: MacbookProps = {
    id: "macbook",
    host: "macbook-pro-2",
    domain: "apps.test",
    proxyPort: 32080,
    address: "100.94.87.92",
    cert,
    key,
    home: join(root, "home"),
    launchAgents: join(root, "LaunchAgents"),
    resolver: join(root, "resolver"),
    program: "/opt/stack/bin/stack.js",
    node: "/usr/local/bin/node",
  }
  return { root, props }
}

test("the host writes a proxy LaunchAgent and bootstraps it", async () => {
  const { props } = fixture()
  const state = fake()
  const attributes = await run(ensureMacbook(props, { runner: state.runner }))
  expect(attributes.proxy).toBe("running")
  expect(attributes.dns).toBe("needs-root")
  expect(attributes.install).toContain("launchctl bootstrap system")
  expect(existsSync(proxyPlistFile(props))).toBe(true)
  expect(existsSync(dnsPlistFile(props))).toBe(true)
  const verbs = state.calls.map((call) => call[1])
  expect(verbs).toContain("bootstrap")
  const plist = await import("node:fs/promises").then((fs) =>
    fs.readFile(proxyPlistFile(props), "utf8"),
  )
  expect(plist).toContain("dev.factory.preview-proxy")
  expect(plist).toContain("--port")
  expect(plist).toContain("32080")
})

test("a loaded, unchanged agent is not restarted", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureMacbook(props, { runner: state.runner }))
  state.calls.length = 0
  await run(ensureMacbook(props, { runner: state.runner }))
  expect(state.calls.some((call) => call[1] === "bootstrap")).toBe(false)
})

test("a missing certificate is a named refusal, not a generated leaf", async () => {
  const { root, props } = fixture()
  const error = await flip(
    ensureMacbook({ ...props, cert: join(root, "absent.crt") }, { runner: fake().runner }),
  )
  expect(error._tag).toBe("MacbookError")
  expect(error.message).toContain("TlsMissing")
  expect(error.message).toContain("mkcert")
})

test("observation reports the proxy and the root-only DNS half", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureMacbook(props, { runner: state.runner }))
  const needsRoot = await run(observeMacbook(props, { runner: state.runner }))
  expect(needsRoot.proxy).toBe("running")
  expect(needsRoot.dns).toBe("needs-root")

  writeFileSync(props.resolver as string, "nameserver 100.94.87.92\n")
  state.dnsLoaded = true
  const running = await run(observeMacbook(props, { runner: state.runner }))
  expect(running.dns).toBe("running")
})

test("an absent host is not adopted", async () => {
  const { props } = fixture()
  const error = await flip(observeMacbook(props, { runner: fake().runner }))
  expect(error._tag).toBe("MacbookError")
  expect(error.message).toContain("MacbookAbsent")
})

test("stopping removes the user agent and keeps the resolver", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureMacbook(props, { runner: state.runner }))
  writeFileSync(props.resolver as string, "nameserver 100.94.87.92\n")
  await run(stopMacbook(props, { runner: state.runner }))
  expect(existsSync(proxyPlistFile(props))).toBe(false)
  expect(existsSync(props.resolver as string)).toBe(true)
  expect(state.calls.some((call) => call[1] === "bootout")).toBe(true)
})
