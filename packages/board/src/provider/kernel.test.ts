import { existsSync, mkdtempSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { expect, test } from "vitest"
import {
  defaultPath,
  ensureKernel,
  kernelArguments,
  kernelLabel,
  kernelPlist,
  kernelPlistFile,
  observeKernel,
  stopKernel,
  type KernelProps,
} from "./kernel.ts"
import type { HostCommandResult, HostRunner } from "./macbook.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const flip = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect))

interface Fake {
  runner: HostRunner
  readonly calls: Array<ReadonlyArray<string>>
  loaded: boolean
  pid: number | undefined
}

const result = (ok: boolean): HostCommandResult => ({
  code: ok ? 0 : 1,
  stdout: "",
  stderr: ok ? "" : "not found",
})

const fake = (): Fake => {
  const state: Fake = {
    calls: [],
    loaded: false,
    pid: undefined,
    runner: async () => result(true),
  }
  const calls = state.calls
  const runner: HostRunner = async (argv) => {
    calls.push([...argv])
    const verb = argv[1]
    if (verb === "print") {
      if (!state.loaded) return result(false)
      return {
        code: 0,
        stdout:
          state.pid === undefined
            ? "state = waiting\n"
            : "state = running\npid = " + String(state.pid) + "\n",
        stderr: "",
      }
    }
    if (verb === "bootstrap") {
      state.loaded = true
      state.pid = 4242
      return result(true)
    }
    if (verb === "bootout") {
      const wasLoaded = state.loaded
      state.loaded = false
      state.pid = undefined
      return result(wasLoaded)
    }
    return result(true)
  }
  state.runner = runner
  return state
}

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "board-kernel-"))
  const props: KernelProps = {
    id: "shop",
    home: join(root, "home"),
    binary: "/opt/tackle/bin/factory.js",
    worker: "harness:opencode",
    intervalMs: 45_000,
    env: { FACTORY_WORKER: "opencode" },
    launchAgents: join(root, "LaunchAgents"),
  }
  return { root, props }
}

test("the plist carries the exact argv, agent label and non-secret environment", () => {
  const { props } = fixture()
  expect(kernelArguments(props)).toEqual([
    "/opt/tackle/bin/factory.js",
    "daemon",
    "run",
    "--worker",
    "harness:opencode",
    "--interval",
    "45000",
  ])
  const plist = kernelPlist(props)
  expect(plist).toContain("<string>" + kernelLabel("shop") + "</string>")
  expect(plist).toContain("dev.factory.kernel.shop")
  expect(plist).toContain("<key>RunAtLoad</key>")
  expect(plist).toContain("<true/>")
  for (const arg of kernelArguments(props)) expect(plist).toContain("<string>" + arg + "</string>")
  expect(plist).toContain("<key>FACTORY_HOME</key>")
  expect(plist).toContain("<string>" + props.home! + "</string>")
  expect(plist).toContain("<key>FACTORY_WORKER</key>")
  expect(plist).toContain("<string>opencode</string>")
  expect(plist).toContain("<key>PATH</key>")
  expect(plist).toContain("<string>" + defaultPath + "</string>")
  expect(plist).not.toContain("_KEY")
  expect(plist).not.toContain("TOKEN")
})

test("a credential-looking environment name never reaches the plist", () => {
  const { props } = fixture()
  const plist = kernelPlist({
    ...props,
    env: { FACTORY_WORKER: "opencode", OPENAI_API_KEY: "sk-must-not-leak" },
  })
  expect(plist).not.toContain("OPENAI_API_KEY")
  expect(plist).not.toContain("sk-must-not-leak")
  expect(plist).toContain("FACTORY_WORKER")
  expect(plist).toContain("<string>" + defaultPath + "</string>")
})

test("reconcile fails rather than writing a secret to an agent file", async () => {
  const { props } = fixture()
  const error = await flip(
    ensureKernel(
      { ...props, env: { GITHUB_TOKEN: "ghp_must_not_leak" } },
      { runner: fake().runner },
    ),
  )
  expect(error._tag).toBe("KernelError")
  expect(error.message).toContain("KernelSecretEnv")
  expect(error.message).toContain("GITHUB_TOKEN")
  expect(existsSync(kernelPlistFile(props))).toBe(false)
})

test("reconcile writes the agent and bootstraps it", async () => {
  const { props } = fixture()
  const state = fake()
  const attributes = await run(ensureKernel(props, { runner: state.runner }))
  expect(attributes.state).toBe("running")
  expect(attributes.pid).toBe(4242)
  expect(attributes.label).toBe("dev.factory.kernel.shop")
  expect(attributes.plist).toBe(kernelPlistFile(props))
  expect(existsSync(kernelPlistFile(props))).toBe(true)
  const bootstrap = state.calls.find((call) => call[1] === "bootstrap")
  expect(bootstrap).toEqual([
    "launchctl",
    "bootstrap",
    "gui/" + String(process.getuid?.() ?? 501),
    kernelPlistFile(props),
  ])
  expect(await readFile(kernelPlistFile(props), "utf8")).toBe(kernelPlist(props))
  expect((await run(observeKernel(props, { runner: state.runner }))).state).toBe("running")
})

test("an unchanged loaded agent is not restarted", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureKernel(props, { runner: state.runner }))
  state.calls.length = 0
  const attributes = await run(ensureKernel(props, { runner: state.runner }))
  expect(attributes.state).toBe("running")
  expect(state.calls.some((call) => call[1] === "bootstrap")).toBe(false)
})

test("a changed interval rewrites the agent and restarts it once", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureKernel(props, { runner: state.runner }))
  state.calls.length = 0
  await run(ensureKernel({ ...props, intervalMs: 90_000 }, { runner: state.runner }))
  expect(state.calls.filter((call) => call[1] === "bootout")).toHaveLength(1)
  expect(state.calls.filter((call) => call[1] === "bootstrap")).toHaveLength(1)
  expect(await readFile(kernelPlistFile(props), "utf8")).toContain("90000")
})

test("delete boots the agent out and removes the plist, idempotently", async () => {
  const { props } = fixture()
  const state = fake()
  await run(ensureKernel(props, { runner: state.runner }))
  state.calls.length = 0
  await run(stopKernel(props, { runner: state.runner }))
  expect(existsSync(kernelPlistFile(props))).toBe(false)
  expect(state.calls.some((call) => call[1] === "bootout")).toBe(true)
  expect(state.loaded).toBe(false)

  // A second delete must not throw when launchd no longer knows the job.
  await run(stopKernel(props, { runner: state.runner }))
  expect(existsSync(kernelPlistFile(props))).toBe(false)
})

test("an absent kernel is not adopted", async () => {
  const { props } = fixture()
  const error = await flip(observeKernel(props, { runner: fake().runner }))
  expect(error._tag).toBe("KernelError")
  expect(error.message).toContain("KernelAbsent")
})
