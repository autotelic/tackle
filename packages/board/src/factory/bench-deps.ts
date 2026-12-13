import { createHash } from "node:crypto"

/**
 * Dependency drift in a bench.
 *
 * A bench is forked from a golden, and a fast-forward moves `/repo` to the branch head
 * without touching `node_modules`. The checkout can therefore describe one dependency
 * set while the installed tree is the golden's older one. The test is a byte comparison
 * of the two lockfiles, supplied as strings so it needs no sandbox to exercise.
 */

export interface LockComparison {
  readonly match: boolean
  readonly repoHash: string
  readonly installedHash: string
}

/** `missing` is a reason, not a hash: an absent lockfile cannot match anything. */
export const lockHash = (text: string | undefined): string =>
  text === undefined ? "missing" : createHash("sha256").update(text).digest("hex").slice(0, 12)

export const compareLockfiles = (input: {
  readonly repo: string | undefined
  readonly installed: string | undefined
}): LockComparison => {
  const repoHash = lockHash(input.repo)
  const installedHash = lockHash(input.installed)
  return {
    match:
      input.repo !== undefined && input.installed !== undefined && input.repo === input.installed,
    repoHash,
    installedHash,
  }
}

const MISSING = "MISSING"

/**
 * One exec answers both questions. Base64 keeps a newline in either lockfile from
 * colliding with the line that delimits the answer, and `MISSING` distinguishes an
 * absent file from an empty one.
 */
export const BENCH_LOCK_PROBE =
  "cd /repo && " +
  "printf 'repo:' && " +
  "{ if test -f pnpm-lock.yaml; then base64 < pnpm-lock.yaml | tr -d '\\n'; else printf '" +
  MISSING +
  "'; fi; } && " +
  "printf '\\ninstalled:' && " +
  "{ if test -f node_modules/.pnpm/lock.yaml; then base64 < node_modules/.pnpm/lock.yaml | tr -d '\\n'; else printf '" +
  MISSING +
  "'; fi; } && " +
  "printf '\\n'"

export interface LockProbe {
  readonly repo: string | undefined
  readonly installed: string | undefined
}

const decode = (raw: string | undefined): string | undefined =>
  raw === undefined || raw === MISSING ? undefined : Buffer.from(raw, "base64").toString("utf8")

/** Read the probe's stdout; a missing marker (or a truncated line) decodes to `undefined`. */
export const parseLockProbe = (stdout: string): LockProbe => {
  const line = (prefix: string): string | undefined =>
    stdout
      .split("\n")
      .find((candidate) => candidate.startsWith(prefix))
      ?.slice(prefix.length)
  return {
    repo: decode(line("repo:")),
    installed: decode(line("installed:")),
  }
}
