import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import { parseBullets, queueTasks, secondTickets, slugOf } from "../src/factory/intake.ts"
import { readEvents } from "../src/factory/events.ts"

/* oxlint-disable plumb/prefer-property-tests -- one list, two appends. */

test("a conversational bullet list is read as items, markers and blanks dropped", () => {
  const text = [
    "Here is the list:",
    "",
    "- halve the slow query",
    "* fix the retry backoff",
    "1. add the missing index",
    "2) name the source",
    "  ",
  ].join("\n")
  // "Here is the list:" is a line without a marker, so it is an item; the markers are not.
  expect(parseBullets(text)).toEqual([
    "Here is the list:",
    "halve the slow query",
    "fix the retry backoff",
    "add the missing index",
    "name the source",
  ])
})

test("the item's words are its identity, not its position", () => {
  expect(slugOf("Halve the slow query!")).toBe("halve-the-slow-query")
  expect(slugOf("--")).toBe("item")
  expect(slugOf("x".repeat(200))).toHaveLength(80)
})

test("a file brief queues as one event, not one per line", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-brief-"))
  try {
    const brief =
      "AUT-529 role editor\n\nRules: build packages you touch\nAcceptance: open the page"
    const queued = await queueTasks({
      id: "ws",
      home,
      at: "2026-11-29T00:00:00.000Z",
      items: [brief],
      whole: true,
    })
    expect(queued.queued).toHaveLength(1)
    const events = await readEvents({ id: "ws", home })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ task: brief })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a chat list queues each item once, with source and ref", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-intake-"))
  try {
    const at = "2026-11-29T00:00:00.000Z"
    const first = await queueTasks({
      id: "ws",
      home,
      at,
      items: ["- halve the slow query", "- fix the retry backoff"],
    })
    expect(first.queued).toEqual(["chat:halve-the-slow-query", "chat:fix-the-retry-backoff"])
    expect(first.known).toEqual([])

    // The chief re-sends the same list at another time: nothing new is queued.
    const again = await queueTasks({
      id: "ws",
      home,
      at: "2026-11-30T00:00:00.000Z",
      items: ["halve the slow query", "fix the retry backoff"],
    })
    expect(again.queued).toEqual([])
    expect(again.known).toEqual(["chat:halve-the-slow-query", "chat:fix-the-retry-backoff"])

    const events = await readEvents({ id: "ws", home })
    expect(events.map((event) => event.id)).toEqual([
      "chat:halve-the-slow-query",
      "chat:fix-the-retry-backoff",
    ])
    expect(events[0]?.kind).toBe("task")
    expect(events[0]?.payload).toEqual({
      task: "halve the slow query",
      source: "chat",
      ref: "halve-the-slow-query",
    })
    expect(events[0]?.provenance).toEqual({
      source: "chat",
      ref: "halve-the-slow-query",
      title: "halve the slow query",
      evidence: "",
      key: "chat:halve-the-slow-query",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the first identifier is the work; the rest are references until they are not", () => {
  expect(
    secondTickets("Close AUT-524 and decide AUT-531 in the same sweep: both ceilings."),
  ).toEqual(["AUT-531"])
  expect(secondTickets("AUT-557 replaces the literal that AUT-556 left behind")).toEqual([])
  // The verb is clause-scoped: a second clause names a second job.
  expect(secondTickets("AUT-557 replaces the literal. Also close AUT-531.")).toEqual(["AUT-531"])
  expect(secondTickets("AUT-557 drops the column (see AUT-556)")).toEqual([])
  expect(secondTickets("AUT-557 supersedes AUT-556 in the limiter")).toEqual([])
  expect(secondTickets("AUT-557 and `AUT-556` share a fixture")).toEqual([])
  expect(secondTickets('AUT-557 rewrites the query "AUT-556" left alone')).toEqual([])
  expect(secondTickets("AUT-557: AUT-557 needs its acceptance test")).toEqual([])
  expect(secondTickets("no ticket named here")).toEqual([])
})

test("a bulleted brief is one event, because its bullets are prose", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-intake-"))
  try {
    const brief = ["Ship AUT-545.", "", "- export the ceiling", "- retire the old flag"].join("\n")
    const result = await queueTasks({
      id: "ws",
      home,
      at: "2026-11-29T00:00:00.000Z",
      items: [brief],
      whole: true,
    })
    expect(result.queued).toHaveLength(1)
    const events = await readEvents({ id: "ws", home })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ task: brief })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a repeated bullet in one list is one item", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-intake-"))
  try {
    const result = await queueTasks({
      id: "ws",
      home,
      at: "2026-11-29T00:00:00.000Z",
      items: ["- trim the log", "- trim the log"],
    })
    expect(result.queued).toEqual(["chat:trim-the-log"])
    expect(result.known).toEqual(["chat:trim-the-log"])
    expect(await readEvents({ id: "ws", home })).toHaveLength(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a signal list is the same surface under another source", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-intake-"))
  try {
    const result = await queueTasks({
      id: "ws",
      home,
      at: "2026-11-29T00:00:00.000Z",
      source: "signal",
      items: ["investigate the 03:00 slow query"],
    })
    expect(result.queued).toEqual(["signal:investigate-the-03-00-slow-query"])
    const events = await readEvents({ id: "ws", home })
    expect(events[0]?.provenance?.source).toBe("signal")
    // Queuing a candidate is all a producer does: the event is pending, not applied.
    expect(events[0]?.status).toBe("pending")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
