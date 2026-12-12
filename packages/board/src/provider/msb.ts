import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { Data, Effect, Schema } from "effect"
import * as Result from "effect/Result"

/**
 * The microsandbox adapter.
 *
 * Everything is argv, and the argv is constructed here rather than scattered through the
 * providers: one place to pin the flags the engine actually has (`--port`, not `-p`, on create)
 * and one place to parse the JSON it prints. A runner is injected so the command shapes are
 * testable without a daemon.
 */

const execFileAsync = promisify(execFile)

export interface ExecResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type Runner = (argv: ReadonlyArray<string>) => Promise<ExecResult>

export const msbRunner =
  (bin = process.env["MSB_BIN"] ?? "msb"): Runner =>
  async (argv) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, [...argv], {
        maxBuffer: 32 * 1024 * 1024,
      })
      return { code: 0, stdout, stderr }
    } catch (cause) {
      const error = cause as {
        readonly code?: number | string
        readonly stdout?: string
        readonly stderr?: string
        readonly message?: string
      }
      return {
        code: typeof error.code === "number" ? error.code : 1,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? error.message ?? String(cause),
      }
    }
  }

export class MsbError extends Data.TaggedError("MsbError")<{
  readonly message: string
}> {}

const SandboxSummary = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  image: Schema.optional(Schema.String),
})

const SummaryList = Schema.Array(SandboxSummary)

const Port = Schema.Struct({
  host_port: Schema.Number,
  guest_port: Schema.Number,
  host_bind: Schema.optional(Schema.String),
  protocol: Schema.optional(Schema.String),
})

const Inspect = Schema.Struct({
  name: Schema.String,
  status: Schema.String,
  config: Schema.optional(
    Schema.Struct({
      image: Schema.optional(Schema.Unknown),
      network: Schema.optional(Schema.Struct({ ports: Schema.optional(Schema.Array(Port)) })),
      resources: Schema.optional(
        Schema.Struct({
          cpus: Schema.optional(Schema.Number),
          memory_mib: Schema.optional(Schema.Number),
        }),
      ),
    }),
  ),
})

export interface SandboxSummaryInfo {
  readonly name: string
  readonly status: string
  readonly image: string | undefined
}

export interface SandboxPort {
  readonly hostPort: number
  readonly guestPort: number
  readonly hostBind: string | undefined
  readonly protocol: string | undefined
}

export interface SandboxInfo {
  readonly name: string
  readonly status: string
  readonly image: string | undefined
  readonly ports: ReadonlyArray<SandboxPort>
  readonly cpus: number | undefined
  readonly memoryMib: number | undefined
}

export interface CreateInput {
  readonly id: string
  readonly image: string
  readonly hostPort?: number | undefined
  readonly guestPort: number
  readonly cpus: number
  readonly memoryMib: number
  readonly rootDiskMib?: number | undefined
  readonly from?: { readonly name: string; readonly checkpoint: string } | undefined
}

export interface ForkInput {
  readonly source: string
  readonly id: string
  readonly hostPort: number
  readonly guestPort: number
}

export interface ExecOptions {
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly cwd?: string | undefined
}

export interface Msb {
  readonly list: Effect.Effect<ReadonlyArray<SandboxSummaryInfo>, MsbError>
  readonly inspect: (id: string) => Effect.Effect<SandboxInfo | undefined, MsbError>
  readonly create: (input: CreateInput) => Effect.Effect<void, MsbError>
  readonly fork: (input: ForkInput) => Effect.Effect<void, MsbError>
  readonly start: (id: string) => Effect.Effect<void, MsbError>
  readonly stop: (id: string) => Effect.Effect<void, MsbError>
  readonly remove: (id: string) => Effect.Effect<void, MsbError>
  readonly pause: (id: string) => Effect.Effect<void, MsbError>
  readonly resume: (id: string) => Effect.Effect<void, MsbError>
  readonly snapshot: (id: string, checkpoint: string) => Effect.Effect<void, MsbError>
  readonly exec: (
    id: string,
    argv: ReadonlyArray<string>,
    options?: ExecOptions,
  ) => Effect.Effect<ExecResult, MsbError>
  readonly configureSnapshots: (mib: number) => Effect.Effect<void, MsbError>
}

const configPath = (): string =>
  process.env["MSB_CONFIG_PATH"] ?? join(homedir(), ".microsandbox", "config.json")

/** `snapshots.max_filesystem_state_mib` is read at create and kept for the sandbox's life. */
const configureSnapshots = (mib: number): Effect.Effect<void, MsbError> =>
  Effect.tryPromise({
    try: async () => {
      const path = configPath()
      const text = await readFile(path, "utf8").catch(() => "{}")
      let parsed: Record<string, unknown> = {}
      try {
        const value = JSON.parse(text) as unknown
        if (value !== null && typeof value === "object" && !Array.isArray(value))
          parsed = value as Record<string, unknown>
      } catch {
        parsed = {}
      }
      const snapshots =
        typeof parsed["snapshots"] === "object" && parsed["snapshots"] !== null
          ? (parsed["snapshots"] as Record<string, unknown>)
          : {}
      if (snapshots["max_filesystem_state_mib"] === mib) return
      snapshots["max_filesystem_state_mib"] = mib
      parsed["snapshots"] = snapshots
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, JSON.stringify(parsed, null, 2) + "\n")
    },
    catch: (cause) => new MsbError({ message: "msb config: " + String(cause) }),
  })

export const makeMsb = (input: {
  readonly runner: Runner
  readonly bin?: string | undefined
}): Msb => {
  const run = (argv: ReadonlyArray<string>) =>
    Effect.tryPromise({
      try: () => input.runner(argv),
      catch: (cause) => new MsbError({ message: String(cause) }),
    })

  const require = (
    argv: ReadonlyArray<string>,
    result: ExecResult,
  ): Effect.Effect<string, MsbError> =>
    result.code === 0
      ? Effect.succeed(result.stdout)
      : Effect.fail(
          new MsbError({
            message:
              (input.bin ?? "msb") +
              " " +
              argv.join(" ") +
              " exited " +
              result.code +
              ": " +
              result.stderr.trim(),
          }),
        )

  const command = (argv: ReadonlyArray<string>) =>
    run(argv).pipe(Effect.flatMap((r) => require(argv, r)))

  return {
    list: Effect.gen(function* () {
      const stdout = yield* command(["list", "--format", "json"])
      const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(SummaryList))(stdout)
      if (Result.isFailure(decoded))
        return yield* Effect.fail(new MsbError({ message: "msb list: " + String(decoded.failure) }))
      return decoded.success.map((row) => ({
        name: row.name,
        status: row.status,
        image: row.image,
      }))
    }),

    inspect: (id) =>
      Effect.gen(function* () {
        const result = yield* run(["inspect", id, "--format", "json"])
        // No sandbox by this name is an absence, not a failure: `read` adopts what exists.
        if (result.code !== 0) return undefined
        const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(Inspect))(result.stdout)
        if (Result.isFailure(decoded))
          return yield* Effect.fail(
            new MsbError({ message: "msb inspect: " + String(decoded.failure) }),
          )
        const row = decoded.success
        const raw = row.config?.image
        const image =
          typeof raw === "string"
            ? raw
            : raw !== null && typeof raw === "object"
              ? ((): string | undefined => {
                  const oci = (raw as { Oci?: { reference?: unknown } }).Oci
                  return typeof oci?.reference === "string" ? oci.reference : undefined
                })()
              : undefined
        return {
          name: row.name,
          status: row.status,
          image,
          ports: (row.config?.network?.ports ?? []).map((port) => ({
            hostPort: port.host_port,
            guestPort: port.guest_port,
            hostBind: port.host_bind,
            protocol: port.protocol,
          })),
          cpus: row.config?.resources?.cpus,
          memoryMib: row.config?.resources?.memory_mib,
        }
      }),

    create: (spec) =>
      Effect.gen(function* () {
        const argv = [
          "create",
          ...(spec.from === undefined
            ? [spec.image]
            : [
                "--from-snapshot",
                spec.from.name,
                "--checkpoint",
                spec.from.checkpoint,
                "--allow-missing-resources",
              ]),
          "--name",
          spec.id,
          "-c",
          String(spec.cpus),
          "-m",
          spec.memoryMib + "M",
          ...(spec.rootDiskMib === undefined ? [] : ["--root-disk", spec.rootDiskMib + "M"]),
          ...(spec.hostPort === undefined ? [] : ["--port", spec.hostPort + ":" + spec.guestPort]),
          "--net",
          "public,host",
        ]
        yield* command(argv)
      }),

    fork: (spec) =>
      command([
        "fork",
        spec.source,
        "-n",
        spec.id,
        "-p",
        spec.hostPort + ":" + spec.guestPort,
        // msb requires explicit authorization to fork a source that carries the local
        // host-backed proxy/DNS resources. A golden is ours and local; inherit them.
        "--dangerously-inherit-resources",
      ]).pipe(Effect.asVoid),

    start: (id) => command(["start", id]).pipe(Effect.asVoid),
    stop: (id) => command(["stop", id]).pipe(Effect.asVoid),
    remove: (id) => command(["rm", "-f", id]).pipe(Effect.asVoid),
    pause: (id) => command(["pause", id]).pipe(Effect.asVoid),
    resume: (id) => command(["resume", id]).pipe(Effect.asVoid),

    snapshot: (id, checkpoint) =>
      command(["snap", "create", id + "-retained", "--sandbox", id, "--name", checkpoint]).pipe(
        Effect.asVoid,
      ),

    exec: (id, argv, options) =>
      Effect.gen(function* () {
        const env = Object.entries(options?.env ?? {}).flatMap(([key, value]) => [
          "--env",
          key + "=" + value,
        ])
        const workdir = options?.cwd === undefined ? [] : ["--workdir", options.cwd]
        return yield* run(["exec", ...env, ...workdir, id, "--", ...argv])
      }),

    configureSnapshots: (mib) => configureSnapshots(mib),
  }
}
