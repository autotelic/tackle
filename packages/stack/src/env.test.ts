import { execFileSync } from "node:child_process"
import { expect, test } from "vitest"
import { EnvError, envFile, installEnvFile, renderEnvFile } from "./env.ts"

type ExecResult = {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const ok = (): ExecResult => ({ code: 0, stdout: "", stderr: "" })

const recorder = () => {
  const calls: Array<ReadonlyArray<string>> = []
  const exec = async (argv: ReadonlyArray<string>): Promise<ExecResult> => {
    calls.push([...argv])
    return ok()
  }
  return { calls, exec }
}

const commandOf = (calls: ReadonlyArray<ReadonlyArray<string>>): string => calls[0]?.[2] ?? ""

test("entries are sorted by key and every line is exported", () => {
  expect(renderEnvFile({ ZED: "last", ALPHA: "first" })).toBe(
    "export ALPHA='first'\nexport ZED='last'\n",
  )
})

test("single quotes are closed, escaped and reopened", () => {
  expect(renderEnvFile({ TOKEN: "it's" })).toBe("export TOKEN='it'\\''s'\n")
})

test("spaces, dollars and backticks stay literal inside the quotes", () => {
  expect(renderEnvFile({ TOKEN: "it's a $HOME `whoami`" })).toBe(
    "export TOKEN='it'\\''s a $HOME `whoami`'\n",
  )
})

test("newlines are preserved inside one quoted value", () => {
  expect(renderEnvFile({ MULTI: "line one\nline two" })).toBe(
    "export MULTI='line one\nline two'\n",
  )
})

test("a key outside the shell identifier shape is refused", () => {
  for (const key of ["lower", "1LEADING", "WITH-DASH", "WITH SPACE", ""])
    expect(() => renderEnvFile({ [key]: "value" })).toThrow(EnvError)
})

test("a missing or empty value is refused", () => {
  expect(() => renderEnvFile({ EMPTY: "" })).toThrow(EnvError)
  expect(() => renderEnvFile({ MISSING: undefined as unknown as string })).toThrow(EnvError)
})

test("the installer sends one command with the base64 payload and a 600 mode", async () => {
  const { calls, exec } = recorder()
  const env = { DATABASE_URL: "postgres://user:pass@host/db" }
  await installEnvFile({ id: "bench-a", env, exec })

  expect(calls).toHaveLength(1)
  expect(calls[0]?.slice(0, 2)).toEqual(["sh", "-lc"])
  const command = commandOf(calls)
  const encoded = Buffer.from(renderEnvFile(env), "utf8").toString("base64")
  expect(command).toContain(encoded)
  expect(command).toContain("chmod 600 " + envFile + ".tmp")
  expect(command).toContain("> " + envFile + ".tmp")
  expect(command).toContain("mv " + envFile + ".tmp " + envFile)
  expect(command).not.toContain(env.DATABASE_URL)
})

test("a non-zero exit is an EnvError naming stderr", async () => {
  const exec = async (): Promise<ExecResult> => ({
    code: 1,
    stdout: "",
    stderr: "permission denied\n",
  })
  const error = await installEnvFile({ id: "bench-a", env: { KEY: "value" }, exec }).catch(
    (cause: unknown) => cause,
  )
  expect(error).toBeInstanceOf(EnvError)
  expect((error as EnvError).message).toContain("permission denied")
})

test("the embedded base64 decodes through a shell back to the rendered file", async () => {
  const { calls, exec } = recorder()
  const env = {
    TOKEN: "it's $HOME `whoami`\nsecond line",
    SPACED: "a b c",
  }
  await installEnvFile({ id: "bench-a", env, exec })

  const encoded = /printf %s (\S+) \| base64 -d/.exec(commandOf(calls))?.[1] ?? ""
  expect(encoded).not.toBe("")
  const decoded = execFileSync("sh", ["-c", "printf %s " + encoded + " | base64 -d"], {
    encoding: "utf8",
  })
  expect(decoded).toBe(renderEnvFile(env))
})
