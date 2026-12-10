import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { runnerFor } from "../src/factory/commit.ts"

test("the runner is found in the package that owns the file, not at the workspace root", () => {
  // pnpm hoists per package: the root had 15 entries and no mocha while services/rest had one.
  const root = mkdtempSync(join(tmpdir(), "runner-"))
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true })
  writeFileSync(join(root, "node_modules", ".bin", "eslint"), "")
  mkdirSync(join(root, "services", "rest", "node_modules", ".bin"), { recursive: true })
  writeFileSync(join(root, "services", "rest", "node_modules", ".bin", "mocha"), "")
  const found = runnerFor({ root, file: "services/rest/test/projectWriteIgnoredFields.test.js" })
  expect(found?.dir).toBe(join(root, "services", "rest"))
  expect(found?.command.endsWith("mocha")).toBe(true)
  expect(runnerFor({ root, file: "scripts/check.test.mjs" })).toBeUndefined()
  rmSync(root, { recursive: true, force: true })
})
