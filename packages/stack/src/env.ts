import { Data } from "effect"

/**
 * The bench environment contract.
 *
 * `benches/seed.sh` sources this file and `benches/supervisord.conf` sources it before the app
 * starts, so the host has to write it at bench creation. It lives outside the worktree because a
 * bench may be rebuilt from a golden without recreating the repository.
 */

export class EnvError extends Data.TaggedError("EnvError")<{
  readonly message: string
}> {}

export const envFile = "/etc/bench/env.sh"

const tmpFile = envFile + ".tmp"

// A shell identifier, not merely a POSIX name: lowercase and leading digits round-trip through
// `export` on some shells but not all, and a bench image may not be bash.
const keyPattern = /^[A-Z_][A-Z0-9_]*$/

const escape = (value: string): string => value.replaceAll("'", "'\\''")

export const renderEnvFile = (env: Readonly<Record<string, string>>): string =>
  Object.keys(env)
    .sort()
    .map((key) => {
      if (!keyPattern.test(key))
        throw new EnvError({ message: "invalid environment key: " + JSON.stringify(key) })
      const value = env[key]
      if (value === undefined || value === "")
        throw new EnvError({ message: "environment value for " + key + " is empty" })
      // Single quotes keep `$`, backticks and newlines literal; only `'` itself needs the
      // close-quote, escaped-quote, reopen-quote dance.
      return "export " + key + "='" + escape(value) + "'\n"
    })
    .join("")

type EnvExec = (argv: ReadonlyArray<string>) => Promise<{
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}>

export const installEnvFile = async (input: {
  readonly id: string
  readonly env: Readonly<Record<string, string>>
  readonly exec: EnvExec
}): Promise<void> => {
  const encoded = Buffer.from(renderEnvFile(input.env), "utf8").toString("base64")
  // Base64 keeps the values out of shell quoting, and the temporary file plus `mv` makes a
  // concurrent source see either the old contract or the new one, never a half-written one.
  const script =
    "printf %s " +
    encoded +
    " | base64 -d > " +
    tmpFile +
    " && chmod 600 " +
    tmpFile +
    " && mv " +
    tmpFile +
    " " +
    envFile

  let result: Awaited<ReturnType<EnvExec>>
  try {
    result = await input.exec(["sh", "-lc", script])
  } catch (cause) {
    throw new EnvError({
      message:
        "install " +
        envFile +
        " for " +
        input.id +
        " failed: " +
        (cause instanceof Error ? cause.message : String(cause)),
    })
  }

  if (result.code !== 0)
    throw new EnvError({
      message:
        "install " +
        envFile +
        " for " +
        input.id +
        " exited " +
        result.code +
        ": " +
        result.stderr.trim(),
    })
}
