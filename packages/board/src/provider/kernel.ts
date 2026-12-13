import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Data, Effect } from "effect"
import { factoryHome } from "./config.ts"
import { expandHome, hostRunner, type HostRunner } from "./macbook.ts"

/**
 * The kernel as a resource.
 *
 * The kernel is the always-on shop: it polls every workstream and starts passes, but it is still
 * a local daemon, and a daemon that a human remembers to start is a daemon that is down. This
 * resource declares the kernel as a per-user LaunchAgent so reconcile is the start and delete is
 * the stop. Nothing leaves the machine: there is no remote daemon and no hosted backend here.
 *
 * The plist carries only non-secret environment. The model key is resolved by the kernel from the
 * host/pi auth in-process, which is why `env` refuses any name that looks like a credential
 * instead of silently writing one to a world-readable agent file.
 */

export class KernelError extends Data.TaggedError("KernelError")<{
  readonly message: string
}> {}

export interface KernelProps {
  readonly id: string
  /** The factory home the daemon serves; defaults to FACTORY_HOME, then ~/.factory. */
  readonly home?: string | undefined
  /** The local `factory` bin; defaults to this package's installed bin. */
  readonly binary?: string | undefined
  /** The worker command; defaults to the OpenCode harness. */
  readonly worker?: string | undefined
  /** Pass interval in milliseconds. */
  readonly intervalMs?: number | undefined
  /** Non-secret environment only; a credential-looking name is refused. */
  readonly env?: Record<string, string> | undefined
  /** Where the per-user agent is written; defaults to ~/Library/LaunchAgents. */
  readonly launchAgents?: string | undefined
}

export interface KernelAttributes {
  readonly id: string
  readonly label: string
  readonly plist: string
  readonly state: "running" | "loaded" | "absent"
  readonly pid?: number
}

export type KernelResource = Alchemy.Resource<"Tackle.Kernel", KernelProps, KernelAttributes>

export const Kernel = Alchemy.Resource<KernelResource>("Tackle.Kernel", {
  // Delete stops the daemon and removes the agent. Retaining a stale plist would leave launchd
  // starting a kernel the stack no longer declares.
  defaultRemovalPolicy: "destroy",
})

export const defaultWorker = "harness:opencode"
export const defaultIntervalMs = 60_000

/**
 * launchd starts an agent with a minimal PATH, but the kernel shells out to `pi auth`, git and
 * node. Without this the daemon starts and then cannot resolve either its model key or its tools.
 */
export const defaultPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

export const kernelLabel = (id: string): string => "dev.factory.kernel." + id

/** The agent file launchd reads; one per kernel id, outside the factory home. */
export const kernelPlistFile = (props: KernelProps): string =>
  join(
    expandHome(props.launchAgents ?? join(homedir(), "Library", "LaunchAgents")),
    kernelLabel(props.id) + ".plist",
  )

export const kernelHome = (props: KernelProps): string => expandHome(props.home ?? factoryHome())

/** The local factory bin; `bin/factory.js` sits at the package root from both src and dist. */
export const kernelBinary = (props: KernelProps): string =>
  expandHome(props.binary ?? fileURLToPath(new URL("../../bin/factory.js", import.meta.url)))

/** The exact argv the agent runs, so a test can pin it without parsing the plist. */
export const kernelArguments = (props: KernelProps): ReadonlyArray<string> => [
  kernelBinary(props),
  "daemon",
  "run",
  "--worker",
  props.worker ?? defaultWorker,
  "--interval",
  String(props.intervalMs ?? defaultIntervalMs),
]

/**
 * A name that belongs in the environment, not in a plist.
 *
 * The check is deliberately on the NAME, not the value: a token is not recognisable by its
 * shape, and the contract is that this prop carries non-secret configuration only.
 */
export const isSecretEnvName = (name: string): boolean =>
  /(^|[_\-])(api[_\-]?key|key|token|secret|password|passwd|credential|authorization)([_\-]|$)/iu.test(
    name,
  )

const uid = (): string => String(process.getuid?.() ?? 501)

const escape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const mergeEnv = (props: KernelProps): Record<string, string> => {
  const env: Record<string, string> = { FACTORY_HOME: kernelHome(props) }
  for (const name of Object.keys(props.env ?? {}).sort()) {
    // Defence in depth: ensureKernel refuses these names, but the plist generator must never be
    // the place a future caller accidentally leaks one either.
    if (isSecretEnvName(name)) continue
    env[name] = props.env![name]!
  }
  // A caller-supplied PATH wins; otherwise launchd's minimal PATH is not enough for git/node/pi.
  if (env["PATH"] === undefined) env["PATH"] = defaultPath
  return env
}

export const kernelPlist = (props: KernelProps): string => {
  const env = mergeEnv(props)
  const log = join(kernelHome(props), "logs", "kernel-" + props.id)
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>" + escape(kernelLabel(props.id)) + "</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...kernelArguments(props).map((arg) => "    <string>" + escape(arg) + "</string>"),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.keys(env).flatMap((name) => [
      "    <key>" + escape(name) + "</key>",
      "    <string>" + escape(env[name]!) + "</string>",
    ]),
    "  </dict>",
    "  <key>StandardOutPath</key>",
    "  <string>" + escape(log + ".out") + "</string>",
    "  <key>StandardErrorPath</key>",
    "  <string>" + escape(log + ".err") + "</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

export interface KernelEnv {
  readonly runner?: HostRunner | undefined
}

const run = (env: KernelEnv): HostRunner => env.runner ?? hostRunner

const readIf = async (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch(() => undefined)

const writeIfChanged = async (path: string, body: string): Promise<boolean> => {
  const existing = await readIf(path)
  if (existing === body) return false
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, body)
  return true
}

interface AgentStatus {
  readonly state: "running" | "loaded" | "absent"
  readonly pid?: number
}

const statusOf = async (runner: HostRunner, label: string): Promise<AgentStatus> => {
  const printed = await runner(["launchctl", "print", "gui/" + uid() + "/" + label])
  if (printed.code !== 0) return { state: "absent" }
  // launchd prints a pid only while the job is actually running; a loaded job waiting for its
  // next start has a state line but no pid.
  const pid = /(?:^|\n)\s*pid = (\d+)/u.exec(printed.stdout)
  return pid === null ? { state: "loaded" } : { state: "running", pid: Number(pid[1]) }
}

const attributesOf = async (props: KernelProps, env: KernelEnv): Promise<KernelAttributes> => {
  const status = await statusOf(run(env), kernelLabel(props.id))
  return {
    id: props.id,
    label: kernelLabel(props.id),
    plist: kernelPlistFile(props),
    state: status.state,
    ...(status.pid === undefined ? {} : { pid: status.pid }),
  }
}

const validate = (props: KernelProps): Effect.Effect<void, KernelError> =>
  Effect.gen(function* () {
    const interval = props.intervalMs ?? defaultIntervalMs
    if (!Number.isInteger(interval) || interval < 1)
      return yield* Effect.fail(
        new KernelError({
          message: "KernelInvalid: " + props.id + " intervalMs must be a positive integer",
        }),
      )
    const secret = Object.keys(props.env ?? {}).find(isSecretEnvName)
    if (secret !== undefined)
      return yield* Effect.fail(
        new KernelError({
          message:
            "KernelSecretEnv: " + props.id + " names " + secret + "; secrets stay in the host",
        }),
      )
  })

/**
 * Reconcile the kernel's LaunchAgent.
 *
 * An unchanged, loaded agent is left alone. A changed plist is booted out and bootstrapped so
 * launchd rereads it; a missing agent is bootstrapped from the file just written.
 */
export const ensureKernel = (
  props: KernelProps,
  env: KernelEnv = {},
): Effect.Effect<KernelAttributes, KernelError> =>
  Effect.gen(function* () {
    yield* validate(props)
    const runner = run(env)
    const plist = kernelPlistFile(props)
    const changed = yield* Effect.tryPromise({
      try: () => writeIfChanged(plist, kernelPlist(props)),
      catch: (cause) => new KernelError({ message: "KernelPlist: " + String(cause) }),
    })
    const status = yield* Effect.promise(() => statusOf(runner, kernelLabel(props.id)))
    if (changed || status.state === "absent") {
      yield* Effect.promise(() =>
        runner(["launchctl", "bootout", "gui/" + uid() + "/" + kernelLabel(props.id)]),
      )
      const booted = yield* Effect.promise(() =>
        runner(["launchctl", "bootstrap", "gui/" + uid(), plist]),
      )
      if (booted.code !== 0)
        return yield* Effect.fail(
          new KernelError({
            message:
              "KernelBootstrap: launchctl exited " +
              String(booted.code) +
              ": " +
              (booted.stderr.trim() || booted.stdout.trim()),
          }),
        )
    }
    return yield* Effect.promise(() => attributesOf(props, env))
  })

/** Observe without writing; absent when neither the agent nor its plist exists. */
export const observeKernel = (
  props: KernelProps,
  env: KernelEnv = {},
): Effect.Effect<KernelAttributes, KernelError> =>
  Effect.gen(function* () {
    const status = yield* Effect.promise(() => statusOf(run(env), kernelLabel(props.id)))
    if (status.state === "absent" && !existsSync(kernelPlistFile(props)))
      return yield* Effect.fail(new KernelError({ message: "KernelAbsent: " + props.id }))
    return yield* Effect.promise(() => attributesOf(props, env))
  })

const removeAgent = async (label: string, plist: string, runner: HostRunner): Promise<void> => {
  // `bootout` is launchd's unload for a per-user agent; it is allowed to fail when the job is
  // already gone, because delete is idempotent.
  await runner(["launchctl", "bootout", "gui/" + uid() + "/" + label])
  await rm(plist, { force: true })
}

/** Stop the agent and remove its plist; removing an absent agent is a no-op. */
export const stopKernel = (
  props: KernelProps,
  env: KernelEnv = {},
): Effect.Effect<void, KernelError> =>
  Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => removeAgent(kernelLabel(props.id), kernelPlistFile(props), run(env)),
      catch: (cause) => new KernelError({ message: "KernelStop: " + String(cause) }),
    })
  })

export const KernelProvider = (env: KernelEnv = {}) =>
  Provider.effect(
    Kernel,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: KernelProps }) {
          return yield* observeKernel(olds, env).pipe(
            Effect.catchTag("KernelError", () => Effect.succeed(undefined)),
          )
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: KernelProps }) {
          return yield* ensureKernel(news, env)
        }),
        delete: Effect.fn(function* ({
          id,
          output,
        }: {
          readonly id: string
          readonly output: KernelAttributes
        }) {
          yield* Effect.tryPromise({
            try: () => removeAgent(output.label, output.plist, run(env)),
            catch: (cause) => new KernelError({ message: "KernelStop: " + String(cause) }),
          })
          yield* Effect.logInfo("Tackle.Kernel " + id + ": agent booted out; plist removed")
        }),
      }
    }),
  )
