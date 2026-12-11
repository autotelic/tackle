import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Data, Effect } from "effect"
import { factoryHome } from "./config.ts"
import { launchdPlist } from "./dns.ts"

/**
 * The Mac host as a resource.
 *
 * On the Mac the factory is not only benches: the machine must terminate TLS for the preview and
 * resolve `*.<domain>` to itself. This resource declares those two facts once and reconciles the
 * unprivileged half (a per-user LaunchAgent for the proxy). The DNS daemon must bind port 53, so
 * its install stays an explicit root step; the resource reports `needs-root` and the exact command
 * instead of pretending it converged.
 *
 * Nothing here is a hosted provider. `msb`, the cert files and the tailnet address are the local
 * host's facts; a remote backend is a different `Bench` engine, not a different `Macbook`.
 */

export class MacbookError extends Data.TaggedError("MacbookError")<{
  readonly message: string
}> {}

export interface HostCommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** A command runner; injected so the launchd calls are asserted without touching the host. */
export type HostRunner = (argv: ReadonlyArray<string>) => Promise<HostCommandResult>

export const hostRunner: HostRunner = async (argv) => {
  const result = spawnSync(argv[0] ?? "", argv.slice(1), { encoding: "utf8" })
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

/**
 * The machine's Tailscale IPv4, read from whichever CLI this Mac has.
 *
 * The Mac app installs the binary outside PATH; a Homebrew install puts it there. Absent is a
 * refusal to state an address the DNS wildcard would answer with, not a default.
 */
export const tailnetAddress = (): string | undefined => {
  for (const binary of ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    const result = spawnSync(binary, ["ip", "-4"], { encoding: "utf8" })
    const first = result.stdout?.split("\n")[0]?.trim()
    if (result.status === 0 && first !== undefined && first !== "") return first
  }
  return undefined
}

export interface MacbookProps {
  readonly id: string
  readonly host: string
  readonly domain: string
  readonly proxyPort: number
  /** The machine's Tailscale IPv4 address; the DNS wildcard answers with it. */
  readonly address: string
  readonly cert: string
  readonly key: string
  readonly home?: string | undefined
  readonly dnsPort?: number | undefined
  /** Where the proxy LaunchAgent is written; defaults to ~/Library/LaunchAgents. */
  readonly launchAgents?: string | undefined
  /** The macOS resolver file; defaults to /etc/resolver/<domain>. */
  readonly resolver?: string | undefined
  /** The stack CLI entry point; defaults to this package's bin. */
  readonly program?: string | undefined
  /** The node binary; defaults to the running one. */
  readonly node?: string | undefined
}

export interface MacbookAttributes {
  readonly id: string
  readonly host: string
  readonly domain: string
  readonly proxyPort: number
  readonly address: string
  readonly cert: string
  readonly key: string
  readonly proxy: "running" | "absent"
  readonly dns: "running" | "needs-root"
  readonly plist: string
  readonly resolver: string
  /** The exact privileged step that installs the resolver and the split-DNS file. */
  readonly install: string
}

export type MacbookResource = Alchemy.Resource<"Tackle.Macbook", MacbookProps, MacbookAttributes>

export const Macbook = Alchemy.Resource<MacbookResource>("Tackle.Macbook", {
  defaultRemovalPolicy: "retain",
})

const proxyLabel = "dev.factory.preview-proxy"
const dnsLabel = "dev.factory.preview-dns"

/** A leading `~` is a host convention, not a path the plist can use. */
export const expandHome = (value: string): string =>
  value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value

const uid = (): string => String(process.getuid?.() ?? 501)

export const proxyPlistFile = (props: MacbookProps): string =>
  join(
    expandHome(props.launchAgents ?? join(homedir(), "Library", "LaunchAgents")),
    proxyLabel + ".plist",
  )

export const dnsPlistFile = (props: MacbookProps): string =>
  join(props.home ?? factoryHome(), dnsLabel + ".plist")

export const resolverFile = (props: MacbookProps): string =>
  props.resolver ?? "/etc/resolver/" + props.domain

const program = (props: MacbookProps): string =>
  props.program ?? fileURLToPath(new URL("../../bin/host.js", import.meta.url))

const node = (props: MacbookProps): string => props.node ?? process.execPath

const escape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

const agentPlist = (input: {
  readonly label: string
  readonly args: ReadonlyArray<string>
  readonly log: string
}): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>" + escape(input.label) + "</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...input.args.map((arg) => "    <string>" + escape(arg) + "</string>"),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>StandardOutPath</key>",
    "  <string>" + escape(input.log) + ".out</string>",
    "  <key>StandardErrorPath</key>",
    "  <string>" + escape(input.log) + ".err</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")

const proxyPlist = (props: MacbookProps): string =>
  agentPlist({
    label: proxyLabel,
    args: [
      node(props),
      program(props),
      "proxy",
      "--port",
      String(props.proxyPort),
      "--key",
      expandHome(props.key),
      "--cert",
      expandHome(props.cert),
    ],
    log: join(props.home ?? factoryHome(), "logs", "preview-proxy"),
  })

const installCommand = (props: MacbookProps): string => {
  const plist = dnsPlistFile(props)
  const target = "/Library/LaunchDaemons/" + dnsLabel + ".plist"
  return (
    "sudo install -m 644 " +
    plist +
    " " +
    target +
    " && sudo launchctl bootout system/" +
    dnsLabel +
    " 2>/dev/null; sudo launchctl bootstrap system " +
    target +
    " && printf 'nameserver " +
    props.address +
    "\\n' | sudo tee " +
    resolverFile(props)
  )
}

export interface MacbookEnv {
  readonly runner?: HostRunner | undefined
}

const run = (env: MacbookEnv) => env.runner ?? hostRunner

const dnsPlist = (props: MacbookProps): string =>
  launchdPlist({
    domain: props.domain,
    address: props.address,
    ...(props.dnsPort === undefined ? {} : { port: props.dnsPort }),
    node: node(props),
    program: program(props),
    label: dnsLabel,
  })

const readIf = async (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch(() => undefined)

const writeIfChanged = async (path: string, body: string): Promise<boolean> => {
  const existing = await readIf(path)
  if (existing === body) return false
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, body)
  return true
}

const proxyLoaded = async (runner: HostRunner): Promise<boolean> =>
  (await runner(["launchctl", "print", "gui/" + uid() + "/" + proxyLabel])).code === 0

const dnsRunning = async (props: MacbookProps, runner: HostRunner): Promise<boolean> =>
  existsSync(resolverFile(props)) &&
  (await runner(["launchctl", "print", "system/" + dnsLabel])).code === 0

const attributes = async (props: MacbookProps, env: MacbookEnv): Promise<MacbookAttributes> => {
  const runner = run(env)
  return {
    id: props.id,
    host: props.host,
    domain: props.domain,
    proxyPort: props.proxyPort,
    address: props.address,
    cert: expandHome(props.cert),
    key: expandHome(props.key),
    proxy: (await proxyLoaded(runner)) ? "running" : "absent",
    dns: (await dnsRunning(props, runner)) ? "running" : "needs-root",
    plist: proxyPlistFile(props),
    resolver: resolverFile(props),
    install: installCommand(props),
  }
}

/**
 * Reconcile the host's unprivileged half.
 *
 * Certificates are the operator's material: `mkcert` is a host tool, not a stack secret. A missing
 * pair is a refusal naming the command, never a generated leaf nobody trusts.
 */
export const ensureMacbook = (
  props: MacbookProps,
  env: MacbookEnv = {},
): Effect.Effect<MacbookAttributes, MacbookError> =>
  Effect.gen(function* () {
    const cert = expandHome(props.cert)
    const key = expandHome(props.key)
    if (!existsSync(cert) || !existsSync(key))
      return yield* Effect.fail(
        new MacbookError({
          message:
            "TlsMissing: " +
            cert +
            " / " +
            key +
            "; run `mkcert -cert-file " +
            cert +
            " -key-file " +
            key +
            " " +
            props.domain +
            " '*." +
            props.domain +
            "`",
        }),
      )
    const runner = run(env)
    const plist = proxyPlistFile(props)
    const changed = yield* Effect.tryPromise({
      try: () => writeIfChanged(plist, proxyPlist(props)),
      catch: (cause) => new MacbookError({ message: "ProxyPlist: " + String(cause) }),
    })
    // The DNS daemon's plist is generated here so the root step is one install, but this process
    // does not bootstrap it: port 53 is a system daemon, not a user agent.
    yield* Effect.tryPromise({
      try: () => writeIfChanged(dnsPlistFile(props), dnsPlist(props)),
      catch: (cause) => new MacbookError({ message: "DnsPlist: " + String(cause) }),
    })
    const loaded = yield* Effect.promise(() => proxyLoaded(runner))
    if (changed || !loaded) {
      yield* Effect.promise(() =>
        runner(["launchctl", "bootout", "gui/" + uid() + "/" + proxyLabel]),
      )
      const booted = yield* Effect.promise(() =>
        runner(["launchctl", "bootstrap", "gui/" + uid(), plist]),
      )
      if (booted.code !== 0)
        return yield* Effect.fail(
          new MacbookError({
            message:
              "ProxyBootstrap: launchctl exited " +
              String(booted.code) +
              ": " +
              (booted.stderr.trim() || booted.stdout.trim()),
          }),
        )
    }
    return yield* Effect.promise(() => attributes(props, env))
  })

/** Observe without writing; absent when neither the proxy nor the resolver exists. */
export const observeMacbook = (
  props: MacbookProps,
  env: MacbookEnv = {},
): Effect.Effect<MacbookAttributes, MacbookError> =>
  Effect.gen(function* () {
    const runner = run(env)
    const loaded = yield* Effect.promise(() => proxyLoaded(runner))
    if (!loaded && !existsSync(proxyPlistFile(props)) && !existsSync(resolverFile(props)))
      return yield* Effect.fail(new MacbookError({ message: "MacbookAbsent: " + props.id }))
    const dns = yield* Effect.promise(() => dnsRunning(props, runner))
    return {
      id: props.id,
      host: props.host,
      domain: props.domain,
      proxyPort: props.proxyPort,
      address: props.address,
      cert: expandHome(props.cert),
      key: expandHome(props.key),
      proxy: loaded ? "running" : "absent",
      dns: dns ? "running" : "needs-root",
      plist: proxyPlistFile(props),
      resolver: resolverFile(props),
      install: installCommand(props),
    }
  })

const stopProxy = async (plist: string, runner: HostRunner): Promise<void> => {
  await runner(["launchctl", "bootout", "gui/" + uid() + "/" + proxyLabel])
  await rm(plist, { force: true })
}

/** Stop the user agent and remove its plist; the DNS daemon is retained for the root step. */
export const stopMacbook = (
  props: MacbookProps,
  env: MacbookEnv = {},
): Effect.Effect<void, MacbookError> =>
  Effect.gen(function* () {
    const runner = run(env)
    yield* Effect.tryPromise({
      try: () => stopProxy(proxyPlistFile(props), runner),
      catch: (cause) => new MacbookError({ message: "ProxyStop: " + String(cause) }),
    })
  })

export const MacbookProvider = (env: MacbookEnv = {}) =>
  Provider.effect(
    Macbook,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: MacbookProps }) {
          return yield* observeMacbook(olds, env).pipe(
            Effect.catchTag("MacbookError", () => Effect.succeed(undefined)),
          )
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: MacbookProps }) {
          return yield* ensureMacbook(news, env)
        }),
        delete: Effect.fn(function* ({
          id,
          output,
        }: {
          readonly id: string
          readonly output: MacbookAttributes
        }) {
          const runner = run(env)
          yield* Effect.tryPromise({
            try: () => stopProxy(output.plist, runner),
            catch: (cause) => new MacbookError({ message: "ProxyStop: " + String(cause) }),
          })
          yield* Effect.logInfo("Tackle.Macbook " + id + ": proxy stopped; resolver retained")
        }),
      }
    }),
  )
