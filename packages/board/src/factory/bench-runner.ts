/**
 * Running a pass inside a microsandbox bench.
 *
 * Deliberately dependency-free, and a plain async function rather than an Effect:
 * the kernel imports this while it is still assembling its own process/exec
 * plumbing, so an Effect or `msb` import here would close an import cycle. The
 * caller supplies the exec — the bench knows how to reach the sandbox, this
 * module only owns the argv shape and the exit-code contract.
 */

/** The kernel's pass vocabulary (`docs/worker-invocation.md` §3). */
export type PassOutcome = "completed" | "failed" | "blocked" | "usage"

/**
 * 0 is completed, 2 is blocked-on-human and 64 is a usage bug in the command we
 * generated. Everything else — including signals reported as negative codes —
 * is a failed pass; an unknown code must never read as success or as a question
 * for a human.
 */
export const outcomeOf = (code: number): PassOutcome => {
  switch (code) {
    case 0:
      return "completed"
    case 2:
      return "blocked"
    case 64:
      return "usage"
    default:
      return "failed"
  }
}

export interface BenchExec {
  readonly exec: (
    argv: ReadonlyArray<string>,
    options?: { readonly env?: Readonly<Record<string, string>>; readonly workdir?: string },
  ) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>
}

export interface BenchRunInput {
  readonly bench: string
  readonly command: string
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>> | undefined
  readonly exec: BenchExec["exec"]
}

export interface BenchRunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  readonly outcome: PassOutcome
}

/**
 * `sh -lc` mirrors how a worker command is run in the room VM: one shell string,
 * the login profile available, and the command's own exit code preserved. A
 * non-zero exit is a result, not an exception — only a rejected exec (the bench
 * itself was unreachable) throws, and that error is the caller's to classify.
 */
export const runInBench = async (input: BenchRunInput): Promise<BenchRunResult> => {
  // `exactOptionalPropertyTypes` is on: omit `env` rather than pass `undefined`.
  const options =
    input.env === undefined
      ? { workdir: input.cwd }
      : { workdir: input.cwd, env: input.env }
  const result = await input.exec(["sh", "-lc", input.command], options)
  return {
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    outcome: outcomeOf(result.code),
  }
}
