import { expect, test } from "vitest"
import { outcomeOf, runInBench, type BenchRunInput } from "./bench-runner.ts"

type ExecCall = {
  readonly argv: ReadonlyArray<string>
  readonly options:
    | { readonly env?: Readonly<Record<string, string>>; readonly workdir?: string }
    | undefined
}

const recorder = (result: {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}): { readonly calls: ReadonlyArray<ExecCall>; readonly exec: BenchRunInput["exec"] } => {
  const calls: Array<ExecCall> = []
  return {
    calls,
    exec: async (argv, options) => {
      calls.push({ argv, options })
      return result
    },
  }
}

test("runs the command through sh -lc", async () => {
  const { calls, exec } = recorder({ code: 0, stdout: "", stderr: "" })

  await runInBench({ bench: "bench-1", command: "pnpm test", cwd: "/work", exec })

  expect(calls[0]?.argv).toEqual(["sh", "-lc", "pnpm test"])
})

test("passes the workdir and env through to exec", async () => {
  const { calls, exec } = recorder({ code: 0, stdout: "", stderr: "" })
  const env = { FACTORY_PASS: "7", TOKEN: "secret" }

  await runInBench({ bench: "bench-1", command: "true", cwd: "/repo/worktree", env, exec })

  expect(calls[0]?.options).toEqual({ workdir: "/repo/worktree", env })
})

test("maps each exit code to its outcome", () => {
  expect(outcomeOf(0)).toBe("completed")
  expect(outcomeOf(1)).toBe("failed")
  expect(outcomeOf(2)).toBe("blocked")
  expect(outcomeOf(64)).toBe("usage")
})

test("an unknown exit code fails rather than succeeding or blocking", () => {
  for (const code of [3, 127, -1, 130]) expect(outcomeOf(code)).toBe("failed")
})

test("a non-zero exit is returned as a result, not thrown", async () => {
  const { exec } = recorder({ code: 2, stdout: "partial", stderr: "needs a human" })

  const result = await runInBench({
    bench: "bench-1",
    command: "exit 2",
    cwd: "/work",
    exec,
  })

  expect(result).toEqual({
    code: 2,
    stdout: "partial",
    stderr: "needs a human",
    outcome: "blocked",
  })
})

test("propagates an exec rejection unchanged", async () => {
  const failure = new Error("bench unreachable")
  const exec: BenchRunInput["exec"] = async () => {
    throw failure
  }

  await expect(
    runInBench({ bench: "bench-1", command: "true", cwd: "/work", exec }),
  ).rejects.toBe(failure)
})
