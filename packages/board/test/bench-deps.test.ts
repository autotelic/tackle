import { expect, test } from "vitest"
import {
  BENCH_LOCK_PROBE,
  compareLockfiles,
  lockHash,
  parseLockProbe,
} from "../src/factory/bench-deps.ts"

const repo = "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n"
const installed = "lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies:\n      a: 1.0.0\n"

test("identical lockfiles match", () => {
  const result = compareLockfiles({ repo, installed: repo })
  expect(result.match).toBe(true)
  expect(result.repoHash).toBe(result.installedHash)
  expect(result.repoHash).toBe(lockHash(repo))
})

test("a fast-forwarded checkout with the golden's old install drifts", () => {
  const result = compareLockfiles({ repo, installed })
  expect(result.match).toBe(false)
  expect(result.repoHash).not.toBe(result.installedHash)
})

test("a missing installed lockfile is drift, not a match", () => {
  const result = compareLockfiles({ repo, installed: undefined })
  expect(result.match).toBe(false)
  expect(result.installedHash).toBe("missing")
  expect(compareLockfiles({ repo: undefined, installed: undefined }).match).toBe(false)
})

test("the probe decodes both lockfiles, and MISSING stays absent", () => {
  const encoded = Buffer.from(repo, "utf8").toString("base64")
  const output = "repo:" + encoded + "\ninstalled:MISSING\n"
  expect(parseLockProbe(output)).toEqual({ repo, installed: undefined })
  expect(BENCH_LOCK_PROBE).toContain("pnpm-lock.yaml")
  expect(BENCH_LOCK_PROBE).toContain("node_modules/.pnpm/lock.yaml")
})
