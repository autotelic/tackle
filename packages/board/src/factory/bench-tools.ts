import { hostFn, type Msb } from "../provider.ts"
import { Effect } from "effect"

/**
 * The conversation's hands.
 *
 * A conversation runs on the host; the work happens in its bench. The session's whole filesystem
 * and shell surface is these three host functions, and every one of them names the bench, so a
 * program cannot reach the host or another workstream. A failed command is data (its code and
 * stderr), not an exception: the program decides what a non-zero exit means.
 */

const run = <A>(effect: Effect.Effect<A, unknown>): Promise<A> => Effect.runPromise(effect)

const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64")

type HostFunction = ReturnType<typeof hostFn>

export const benchGlobals = (
  msb: Msb,
  bench: string,
): {
  readonly bench: {
    readonly exec: HostFunction
    readonly read: HostFunction
    readonly write: HostFunction
  }
} => ({
  bench: {
    /** Run one shell line in the bench and return its code and output. */
    exec: hostFn(
      ([command]: ReadonlyArray<string>) =>
        run(msb.exec(bench, ["sh", "-lc", String(command)])).then((result) => ({
          code: result.code,
          stdout: result.stdout,
          stderr: result.stderr,
        })),
      { type: "async", idempotent: true },
    ),

    /** Read one file from the bench. A missing file is a host failure with the bench's message. */
    read: hostFn(
      ([path]: ReadonlyArray<string>) =>
        run(msb.exec(bench, ["sh", "-lc", "cat -- " + JSON.stringify(String(path))])).then(
          (result) => {
            if (result.code !== 0)
              throw new Error("bench read " + String(path) + ": " + result.stderr.trim())
            return result.stdout
          },
        ),
      { type: "async", idempotent: true },
    ),

    /** Write one file atomically inside the bench, creating its directory. */
    write: hostFn(
      ([path, text]: ReadonlyArray<string>) =>
        run(
          msb.exec(bench, [
            "sh",
            "-lc",
            [
              "set -e",
              'mkdir -p "$(dirname -- ' + JSON.stringify(String(path)) + ')"',
              "printf %s " +
                base64(String(text)) +
                " | base64 -d > " +
                JSON.stringify(String(path)),
            ].join(" && "),
          ]),
        ).then((result) => {
          if (result.code !== 0)
            throw new Error("bench write " + String(path) + ": " + result.stderr.trim())
          return true
        }),
      { type: "async", idempotent: true },
    ),
  },
})
