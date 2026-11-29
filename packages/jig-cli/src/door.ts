import { Predicate } from "effect"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { findProjectBin } from "./launcher.ts"

const EXIT = { notFound: 127, infrastructure: 3 } as const

/** Run a chosen binary; an EACCES or a broken shebang is infrastructure, not a decline. */
const runChosen = (command: string, args: ReadonlyArray<string>): number => {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.error !== undefined) return EXIT.infrastructure
  return result.status ?? EXIT.infrastructure
}

/** Whether this invocation names the tool the door opens. */
export const isDoorInvocation =
  (name: string): Predicate.Predicate<ReadonlyArray<string>> =>
  (argv) =>
    argv[2] === name

/**
 * Open one sibling CLI. The door maps nothing: the tool's exit codes are its own, and a missing
 * binary is 127, the shell's number.
 *
 * The project's own bin wins, then PATH, then this package's sibling build. A repo that pins the
 * tool is telling us which code its terminals run; the sibling is only for dogfooding tackle.
 */
export const runDoor = (input: {
  readonly argv: ReadonlyArray<string>
  readonly name: string
  readonly dist: string
  readonly source: string
}): number => {
  const args = input.argv.slice(3)
  const project = findProjectBin({ cwd: process.cwd(), name: input.name, exists: existsSync })
  if (project._tag === "Found") return runChosen(project.path, args)

  const onPath = spawnSync(input.name, args, { stdio: "inherit" })
  if (onPath.error === undefined) return onPath.status ?? EXIT.infrastructure
  const code = "code" in onPath.error ? onPath.error.code : undefined
  if (code !== "ENOENT") return EXIT.infrastructure

  const target = existsSync(input.dist) ? input.dist : input.source
  if (!existsSync(target)) return EXIT.notFound
  return runChosen(process.execPath, ["--conditions=development", target, ...args])
}
