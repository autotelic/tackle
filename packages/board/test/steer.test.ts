/* oxlint-disable plumb/prefer-property-tests -- one fixed note and one CLI boundary fixture. */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import {
  appendSteer,
  readSteer,
  roomSteerFile,
  scopeSteer,
  steerAttribution,
  steerFile,
  steerNotes,
} from "../src/factory/steer.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

const cli = fileURLToPath(new URL("../src/factory/cli.ts", import.meta.url))

test("a steer is an actor/timestamped note appended to the workstream's file", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-"))
  try {
    const home = join(root, "home")
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(), by: "tester", text: "try the refusal path" },
    })
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(60000), by: "tester", text: "and keep the old one" },
    })
    const text = readFileSync(steerFile({ id: "permissions-1862", home }), "utf8")
    expect(text.startsWith("# Steering — permissions-1862\n")).toBe(true)
    expect(text).toContain("## " + clock.iso() + " — tester")
    expect(text).toContain("try the refusal path")
    expect(text).toContain("## " + clock.iso(60000) + " — tester")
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
      note: { at: clock.iso(), by: "tester", text: "obey me first" },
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

test("a note file parses back into its actor/timestamped notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-parse-"))
  try {
    const home = join(root, "home")
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(), by: "tester", text: "try the refusal path" },
    })
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(60000), by: "someone", text: "keep the old one" },
    })
    const text = (await readSteer({ id: "permissions-1862", home })) ?? ""
    expect(steerNotes(text)).toEqual([
      { at: clock.iso(), by: "tester", text: "try the refusal path" },
      { at: clock.iso(60000), by: "someone", text: "keep the old one" },
    ])
    // A hand-edited heading is skipped, not a reason to lose the notes around it.
    expect(steerNotes("# Steering — x\n\n## not a heading\n\nignored\n")).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("a note a human appends mid-pass reaches the scoped file the receipt quotes", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-mid-pass-"))
  try {
    const home = join(root, "home")
    // A pass scopes the notes it starts with into a fresh per-pass file and hands the worker
    // that path. A note written before the pass began lands in the scope; a note written after
    // (`mid-pass`) must reach the same scope or steering only works before anyone knows enough.
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(0), by: "human", text: "start with the refusal path" },
    })
    const scope = await scopeSteer({
      id: "permissions-1862",
      pass: 1,
      since: clock.iso(0),
      home,
    })
    expect(scope.kept).toBe(1)

    // Mid-pass: a human appends to the canonical file while the worker is running. `appendSteer`
    // fans the note into every live scope for the workstream.
    await appendSteer({
      id: "permissions-1862",
      home,
      note: { at: clock.iso(60_000), by: "human", text: "quote me mid pass" },
    })

    // The receipt reads the scoped file, so the mid-pass note is quoted, oldest first.
    const quoted = await steerAttribution({
      id: "permissions-1862",
      home,
      path: scope.path,
    })
    expect(quoted.map((note) => note.text)).toEqual([
      "start with the refusal path",
      "quote me mid pass",
    ])
    expect(quoted[1]?.by).toBe("human")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

test("attribution quotes the last few notes, each truncated", async () => {
  const root = mkdtempSync(join(tmpdir(), "factory-steer-attribution-"))
  try {
    const home = join(root, "home")
    for (let index = 0; index < 7; index += 1)
      await appendSteer({
        id: "permissions-1862",
        home,
        note: {
          at: clock.iso(index * 60_000),
          by: "tester",
          text: "note " + String(index) + " " + "x".repeat(600),
        },
      })
    expect(await steerAttribution({ id: "never-steered", home })).toEqual([])
    const notes = await steerAttribution({ id: "permissions-1862", home })
    expect(notes.map((note) => note.text.slice(0, 6))).toEqual([
      "note 2",
      "note 3",
      "note 4",
      "note 5",
      "note 6",
    ])
    expect(notes.every((note) => note.text.length === 500)).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
