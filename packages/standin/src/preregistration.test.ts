import { readdirSync, readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"

// A pre-registration is only worth the signature it carries. The one rule that cannot be forgotten by accident:
// if a promotion receipt exists anywhere in the tree, no pre-registration may still be a draft. A draft plus a
// promotion is a number nobody agreed to measure.

const root = fileURLToPath(new URL("../../../", import.meta.url))
const preregDir = join(root, "docs/standin/preregistration")

const preregistrations = (): ReadonlyArray<{
  readonly file: string
  readonly status: string
  readonly version: string
}> =>
  readdirSync(preregDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      const parsed = JSON.parse(readFileSync(join(preregDir, file), "utf8")) as {
        version?: unknown
        status?: unknown
      }
      return {
        file,
        version: typeof parsed.version === "string" ? parsed.version : "?",
        status: typeof parsed.status === "string" ? parsed.status : "missing",
      }
    })

/** Any file that looks like a promotion receipt, wherever it lives under docs/standin. */
const receipts = (dir: string): ReadonlyArray<string> => {
  if (!existsSync(dir)) return []
  const found: Array<string> = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...receipts(path))
      continue
    }
    if (entry.name.includes("receipt") && entry.name.endsWith(".json")) found.push(path)
  }
  return found
}

test("every pre-registration declares a version and a status", () => {
  const files = preregistrations()
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) {
    expect(file.version, file.file + " has no version").not.toBe("?")
    expect(["draft", "signed"], file.file + " has an unknown status").toContain(file.status)
  }
})

test("a promotion receipt cannot exist while a pre-registration is a draft", () => {
  const found = receipts(join(root, "docs/standin"))
  const drafts = preregistrations().filter((file) => file.status === "draft")
  if (found.length === 0) return
  expect(
    drafts.map((file) => file.file),
    "promotion receipts exist (" + found.join(", ") + ") while these pre-registrations are drafts",
  ).toEqual([])
})

test("the draft state is stated in the directory's own README", () => {
  const readme = readFileSync(join(preregDir, "README.md"), "utf8")
  expect(readme.toLowerCase()).toContain("nothing in this directory binds until it is signed")
})
