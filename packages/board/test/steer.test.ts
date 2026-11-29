/* oxlint-disable plumb/prefer-property-tests -- one fixed note and one CLI boundary fixture. */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import { appendSteer, readSteer, roomSteerFile, steerFile } from "../src/factory/steer.ts"

const cli = fileURLToPath(new URL("../src/factory/cli.ts", import.meta.url))

test("a steer is an actor/timestamped note appended to the workstream's file", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-"))
  try {
    const home = join(root, "home")
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: "2026-11-23T00:00:00.000Z", by: "tester", text: "try the refusal path" },
    })
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: "2026-11-23T00:01:00.000Z", by: "tester", text: "and keep the old one" },
    })
    const text = readFileSync(steerFile({ id: "permissions-1862", home }), "utf8")
    expect(text.startsWith("# Steering — permissions-1862\n")).toBe(true)
    expect(text).toContain("## 2026-11-23T00:00:00.000Z — tester")
    expect(text).toContain("try the refusal path")
    expect(text).toContain("## 2026-11-23T00:01:00.000Z — tester")
    expect(text).toContain("and keep the old one")
    expect(await readSteer({ id: "permissions-1862", home })).toBe(text)
    expect(await readSteer({ id: "never-steered", home })).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("a bound workstream gets the room projection the guest reads", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-room-"))
  try {
    const home = join(root, "home")
    const room = { id: "permissions-1862", root: join(root, "rooms") }
    await appendSteer({
      id: "permissions-1862",
      home,
      room,
      note: { at: "2026-11-23T00:00:00.000Z", by: "tester", text: "obey me first" },
    })
    expect(readFileSync(steerFile({ id: "permissions-1862", home }), "utf8")).toContain(
      "obey me first",
    )
    expect(readFileSync(roomSteerFile({ id: "permissions-1862", room }), "utf8")).toContain(
      "obey me first",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("factory steer writes the canonical note from the command line", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-cli-"))
  try {
    const home = join(root, "home")
    execFileSync(
      process.execPath,
      [
        "--conditions=development",
        cli,
        "steer",
        "--id",
        "permissions-1862",
        "--text",
        "use the existing desk",
        "--by",
        "tester",
      ],
      { encoding: "utf8", env: { ...process.env, FACTORY_HOME: home } },
    )
    const text = readFileSync(join(home, "steer", "permissions-1862.md"), "utf8")
    expect(text).toContain("use the existing desk")
    expect(text).toContain("— tester")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
