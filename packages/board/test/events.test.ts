import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  appendEvent,
  bounded,
  claimEvent,
  claimedLive,
  consumeEvents,
  EVIDENCE_LIMIT,
  isSource,
  provenanceOf,
  readClaims,
  readEvents,
  type Event,
} from "../src/factory/events.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

/* oxlint-disable plumb/prefer-property-tests -- two appends and one log. */

const task = (input: {
  readonly id: string
  readonly at: string
  readonly key?: string | undefined
}): Event => ({
  id: input.id,
  kind: "task",
  at: input.at,
  payload: { task: "halve the slow query" },
  status: "pending",
  ...(input.key === undefined
    ? {}
    : {
        provenance: provenanceOf({
          source: "signal",
          ref: "logs/slow-query.log",
          title: "Slow query at 03:00",
          evidence: "SELECT * FROM orders took 41s",
          key: input.key,
        }),
      }),
})

test("the same event id is queued once", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-events-"))
  try {
    const event = task({ id: "task-1", at: clock.iso() })
    expect(await appendEvent({ id: "ws", home, event })).toBe(true)
    expect(await appendEvent({ id: "ws", home, event })).toBe(false)
    expect((await readEvents({ id: "ws", home })).map((each) => each.id)).toEqual(["task-1"])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a retired event is revived by queueing the same item again", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-events-revive-"))
  try {
    const at = "2026-11-29T00:00:00.000Z"
    expect(await appendEvent({ id: "ws", home, event: task({ id: "task-1", at, key: "k" }) })).toBe(
      true,
    )
    await consumeEvents({ id: "ws", home, ids: ["task-1"] })
    // Retiring the event did not retire the request: a re-queue of the same item is work again,
    // not a duplicate. It used to answer 'already queued' and leave nothing pending.
    const again = task({ id: "task-2", at: "2026-11-29T01:00:00.000Z", key: "k" })
    expect(await appendEvent({ id: "ws", home, event: again })).toBe(true)
    const events = await readEvents({ id: "ws", home })
    expect(events).toHaveLength(1)
    expect(events[0]?.id).toBe("task-2")
    expect(events[0]?.status).toBe("pending")
    expect(events[0]?.at).toBe("2026-11-29T01:00:00.000Z")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a claim names the manual runner holding an event, and expires", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-events-claim-"))
  try {
    const at = "2026-11-29T00:00:00.000Z"
    await appendEvent({ id: "ws", home, event: task({ id: "task-1", at }) })
    expect(await claimEvent({ id: "ws", home, eventId: "task-1", by: "manual", at })).toBe(
      "claimed",
    )
    // The daemon scans every minute; a claim is the window a human gets to start the pass.
    expect(await claimEvent({ id: "ws", home, eventId: "task-1", by: "daemon", at })).toBe(
      "live-claim",
    )
    const claims = await readClaims({ id: "ws", home })
    expect(claimedLive(claims, "task-1", Date.parse(at) + 60_000)?.by).toBe("manual")
    expect(claimedLive(claims, "task-1", Date.parse(at) + 11 * 60_000)).toBeUndefined()
    await consumeEvents({ id: "ws", home, ids: ["task-1"] })
    expect(await claimEvent({ id: "ws", home, eventId: "task-1", by: "manual", at })).toBe(
      "not-pending",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a second producer of the same item is not a second event", async () => {
  const home = mkdtempSync(join(tmpdir(), "factory-events-"))
  try {
    const at = clock.iso()
    expect(await appendEvent({ id: "ws", home, event: task({ id: "task-1", at, key: "k" }) })).toBe(
      true,
    )
    // A chat list that names the same item, and a re-run of the signal script, both dedupe on key.
    expect(await appendEvent({ id: "ws", home, event: task({ id: "task-2", at, key: "k" }) })).toBe(
      false,
    )
    const events = await readEvents({ id: "ws", home })
    expect(events).toHaveLength(1)
    expect(events[0]?.provenance?.source).toBe("signal")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("evidence is bounded, so a pasted report stays evidence", () => {
  expect(EVIDENCE_LIMIT).toBe(500)
  const long = "x".repeat(EVIDENCE_LIMIT + 200)
  const provenance = provenanceOf({
    source: "signal",
    ref: "reports/daily.md",
    title: "Daily report",
    evidence: long,
  })
  expect(provenance.evidence).toHaveLength(EVIDENCE_LIMIT)
  expect(provenance.evidence.endsWith("…")).toBe(true)
  expect(bounded("  trim me  ")).toBe("trim me")
  // The key defaults to source and ref, so no producer has to invent one.
  expect(provenance.key).toBe("signal:reports/daily.md")
})

test("only the three drivers are sources", () => {
  expect(["linear", "chat", "signal"].every(isSource)).toBe(true)
  expect(isSource("cron")).toBe(false)
})
