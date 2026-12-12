import { spawn } from "node:child_process"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { SandboxError, Sandboxes, type SandboxHandle } from "@alchemy.run/ai"
import { msbRunner, type Runner } from "./msb.ts"

/**
 * `AI.Sandboxes` over a running bench.
 *
 * The harness asks for one sandbox per session, keyed by an OpenCode-generated key. A
 * workstream has exactly one bench, so the key is ignored: every session of this harness
 * runs in the bench the layer was built for.
 *
 * The experiment that proved this seam ran the real `@alchemy.run/opencode` CodingTools
 * against a microVM, and its findings are encoded here:
 * - `msb exec` reports a command's exit code, and also `1` for an msb error; `1` with an
 *   `error:` line is infrastructure and becomes a `SandboxError`.
 * - `msb --timeout` takes whole seconds, so a millisecond budget rounds up.
 * - `suspend`/`remove` are not idempotent in msb; both inspect first.
 * - `start` is a foreground `msb exec` child. Killing it kills the guest command (verified),
 *   and its two fds keep cross-stream order, which `-d` plus two `logs --follow` clients do not.
 */

export interface MsbSandboxesInput {
  /** The bench's sandbox name. */
  readonly name: string
  readonly runner?: Runner
}

const messageOf = (cause: unknown): string =>
  cause !== null && typeof cause === "object" && "message" in cause
    ? String(cause.message)
    : String(cause)

const isMsbError = (result: { readonly code: number; readonly stderr: string }): boolean =>
  result.code === 1 && result.stderr.trimStart().startsWith("error:")

export const MsbSandboxes = (input: MsbSandboxesInput): Layer.Layer<Sandboxes> => {
  const run = input.runner ?? msbRunner()
  const name = input.name

  const execArgv = (options: { cwd?: string; env?: Record<string, string>; timeout?: number }) => {
    const env = Object.entries(options.env ?? {}).flatMap(([key, value]) => [
      "--env",
      key + "=" + value,
    ])
    const workdir = options.cwd === undefined ? [] : ["--workdir", options.cwd]
    const timeout =
      options.timeout === undefined
        ? []
        : ["--timeout", String(Math.max(1, Math.ceil(options.timeout / 1000)))]
    return [...env, ...workdir, ...timeout, name, "--"]
  }

  const handle: SandboxHandle = {
    exec: (command, options) =>
      Effect.tryPromise({
        try: async () => {
          const argv = typeof command === "string" ? ["bash", "-lc", command] : [...command]
          const timeout = options?.timeout === undefined ? undefined : Number(options.timeout)
          const result = await run(["exec", ...execArgv({ ...options, timeout }), ...argv])
          if (isMsbError(result))
            throw new SandboxError({
              operation: "exec",
              code: "msb",
              message: result.stderr.trim(),
            })
          return {
            exitCode: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
          }
        },
        catch: (cause) =>
          cause instanceof SandboxError
            ? cause
            : new SandboxError({ operation: "exec", code: "unknown", message: messageOf(cause) }),
      }),

    start: (command, options) =>
      Effect.sync(() => {
        const argv = typeof command === "string" ? ["bash", "-lc", command] : [...command]
        const child = spawn("msb", ["exec", ...execArgv(options ?? {}), ...argv], {
          stdio: ["pipe", "pipe", "pipe"],
        })
        const output = Stream.merge(
          Stream.fromAsyncIterable(
            child.stdout,
            (cause) =>
              new SandboxError({ operation: "start", code: "stdout", message: messageOf(cause) }),
          ).pipe(Stream.map((data: Buffer) => ({ fd: "stdout" as const, data }))),
          Stream.fromAsyncIterable(
            child.stderr,
            (cause) =>
              new SandboxError({ operation: "start", code: "stderr", message: messageOf(cause) }),
          ).pipe(Stream.map((data: Buffer) => ({ fd: "stderr" as const, data }))),
        )
        return {
          output,
          kill: () => Effect.sync(() => void child.kill("SIGKILL")),
        }
      }),
  }

  return Layer.succeed(Sandboxes, {
    open: () => Effect.succeed(handle),
    suspend: () =>
      Effect.promise(async () => {
        const info = await run(["inspect", name, "--format", "json"])
        if (info.code === 0) await run(["stop", name])
      }),
    remove: () =>
      Effect.promise(async () => {
        const info = await run(["inspect", name, "--format", "json"])
        if (info.code === 0) await run(["rm", "-f", name])
      }),
  })
}
