/* oxlint-disable plumb/prefer-property-tests -- one fixture per case: a printed line, a plan boundary, an import cursor. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import {
  ATTENTION_STATUS,
  attentionHeartbeat,
  attentionLine,
  chiefDir,
  chiefImport,
  chiefMailWake,
  chiefWake,
  decodeChiefCheckpoint,
  emptyChiefCheckpoint,
  envelopeRef,
  firstTicket,
  handoffApply,
  handoffFile,
  handoffPlan,
  handoffRecord,
  heartbeatReport,
  readTranscript,
  type Row,
} from "../src/factory/chief.ts"

const at = "2026-12-01T00:00:00.000Z"
const session = "01a0307a-3a69-7792-9b42-b15c72393296"

const row = (over: Partial<Row> = {}): Row => ({
  id: "tech-seams",
  phase: "build",
  head: "0".repeat(40),
  checkpoint: { sha: "1".repeat(40) },
  notify: { session, transport: "board" },
  running: null,
  pendingEvents: 0,
  nextEvent: null,
  openDesk: null,
  held: null,
  lastReceipt: null,
  ...over,
})

const homes: Array<string> = []
const home = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "factory-chief-"))
  homes.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of homes.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/* ---------------------------------------------------------------- attention dedupe */

test("a wake with an unchanged printed line tells the session nothing, twice", () => {
  const rows = [row()]
  const first = chiefWake({ rows, session, checkpoint: emptyChiefCheckpoint(at), at })
  expect(first.announce).toEqual(attentionLine(row()))
  expect(first.checkpoint.announcements).toBe(1)

  const second = chiefWake({ rows, session, checkpoint: first.checkpoint, at })
  expect(second.announce).toBeNull()
  expect(second.checkpoint.announcements).toBe(1)

  // A third wake is the same statement: the map, not a memory of "last time", is the authority.
  const third = chiefWake({ rows, session, checkpoint: second.checkpoint, at })
  expect(third.announce).toBeNull()
  expect(third.checkpoint.printed).toEqual(first.checkpoint.printed)
})

test("a changed line is announced once, and a field the line does not print is not attention", () => {
  const seeded = chiefWake({
    rows: [row()],
    session,
    checkpoint: emptyChiefCheckpoint(at),
    at,
  })
  // `head` moves on every pushed checkpoint; it is not in the line, so it is not a wake.
  const moved = chiefWake({
    rows: [row({ head: "2".repeat(40) })],
    session,
    checkpoint: seeded.checkpoint,
    at,
  })
  expect(moved.announce).toBeNull()

  const finished = chiefWake({
    rows: [row({ phase: "land", running: { pass: 3 } })],
    session,
    checkpoint: moved.checkpoint,
    at,
  })
  expect(finished.announce).toContain("phase land")
  expect(finished.announce).toContain("pass #3")
})

test("another session and an intercom workstream are not this session's attention", () => {
  const wake = chiefWake({
    rows: [
      row({ id: "other-session", notify: { session: "someone-else", transport: "board" } }),
      row({ id: "intercom", notify: { session, transport: "intercom" } }),
      row({ id: "unbound", notify: undefined }),
    ],
    session,
    checkpoint: emptyChiefCheckpoint(at),
    at,
  })
  expect(wake.announce).toBeNull()
  expect(wake.checkpoint.printed).toEqual({})
})

/* ---------------------------------------------------------------- durable survival */

test("the chief journal is addressed by the session id, so a reload finds the same one", () => {
  const factory = home()
  const directory = chiefDir({ session, home: factory })
  expect(directory).toEqual(chiefDir({ session, home: factory }))
  expect(directory).toContain(encodeURIComponent(session))
  expect(chiefDir({ session: "another", home: factory })).not.toEqual(directory)
  expect(handoffFile({ session, home: factory })).toEqual(join(directory, "handoff.json"))
})

test("a checkpoint outlives the process that committed it and still suppresses a reprint", () => {
  const factory = home()
  const directory = chiefDir({ session, home: factory })
  mkdirSync(directory, { recursive: true })
  const journal = join(directory, "checkpoint.json")
  const rows = [row()]

  // First process: prints the line and commits what it printed.
  const first = chiefWake({ rows, session, checkpoint: emptyChiefCheckpoint(at), at })
  writeFileSync(journal, JSON.stringify(first.checkpoint) + "\n")

  // Second process: no memory of the first, only the journal.
  const reloaded = decodeChiefCheckpoint(JSON.parse(readFileSync(journal, "utf8")))
  const second = chiefWake({ rows, session, checkpoint: reloaded, at })
  expect(second.announce).toBeNull()
  expect(reloaded.printed).toEqual(first.checkpoint.printed)

  // The truth moved while nothing was awake: the wake that reads it is the one that tells.
  const changed = chiefWake({
    rows: [row({ openDesk: { id: "desk-7" } })],
    session,
    checkpoint: second.checkpoint,
    at,
  })
  expect(changed.announce).toContain("desk desk-7")
})

test("a torn or older checkpoint degrades to printing once, never to a wrong line", () => {
  expect(decodeChiefCheckpoint(undefined)).toEqual(emptyChiefCheckpoint(""))
  expect(decodeChiefCheckpoint("not a checkpoint")).toEqual(emptyChiefCheckpoint(""))
  expect(
    decodeChiefCheckpoint({
      printed: { kept: "a line", dropped: 3 },
      imported: -2,
      announcements: "many",
      at: 7,
    }),
  ).toEqual({
    printed: { kept: "a line" },
    imported: 0,
    announcements: 0,
    seen: [],
    at: "",
  })
})

/* ---------------------------------------------------------------- the attention heartbeat */

test("a session publishes attention.status for its workstreams, and a dead one is explicit", () => {
  const beat = attentionHeartbeat({
    host: "bench.local",
    actor: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    workstreams: ["tech-seams", "board"],
    ttl: 60,
    at,
  })
  expect(beat.$type).toBe(ATTENTION_STATUS)
  expect(beat.workstreams).toEqual(["tech-seams", "board"])

  const fresh = heartbeatReport({ heartbeat: beat, now: Date.parse(at) + 5_000 })
  expect(fresh.state).toBe("alive")

  // A stopped task says so; it does not become an absence the chief has to infer.
  expect(
    heartbeatReport({
      heartbeat: { ...beat, stopped: true },
      now: Date.parse(at) + 5_000,
    }),
  ).toMatchObject({ state: "stopped", reason: "the attention task reported stopped" })

  // Silence past the ttl is stale, and the reason names the age and the ttl.
  const stale = heartbeatReport({ heartbeat: beat, now: Date.parse(at) + 90_000 })
  expect(stale.state).toBe("stale")
  expect(stale.reason).toContain("90s old")
  expect(stale.reason).toContain("60s ttl")

  // A missing or torn file is not a quiet "alive": it is a stopped task with a reason.
  expect(heartbeatReport({ heartbeat: undefined, now: Date.parse(at) }).state).toBe("stopped")
  expect(heartbeatReport({ heartbeat: { at: "not a time" }, now: 0 }).state).toBe("stale")
})

/* ---------------------------------------------------------------- one wake per envelope */

const arrival = (messageId: string, state?: string): Record<string, unknown> => ({
  receipt: {
    message: { senderDid: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", messageId },
    ...(state === undefined ? {} : { state }),
  },
})

test("one wake per envelope, whether the duplicate is in the page or the last process", () => {
  const checkpoint = emptyChiefCheckpoint(at)
  const first = chiefMailWake({
    arrivals: [arrival("m1"), arrival("m1"), arrival("m2"), arrival("m3", "acked")],
    checkpoint,
  })
  expect(first.woke).toEqual([
    envelopeRef({ senderDid: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", messageId: "m1" }),
    envelopeRef({ senderDid: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", messageId: "m2" }),
  ])

  // A restarted task reads the same page again: the checkpoint, not process memory, suppresses
  // the second turn, and one genuinely new envelope is still news.
  const second = chiefMailWake({
    arrivals: [arrival("m1"), arrival("m2"), arrival("m4")],
    checkpoint: first.checkpoint,
  })
  expect(second.woke).toEqual([
    envelopeRef({ senderDid: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", messageId: "m4" }),
  ])
  expect(second.checkpoint.seen).toHaveLength(3)
})

/* ---------------------------------------------------------------- the imported conversation */

const transcript = [
  JSON.stringify({ type: "session", version: 3, id: session, cwd: "/work/repo" }),
  JSON.stringify({ type: "model_change", id: "m1", provider: "opencode-go", modelId: "x" }),
  JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "take over ticket task-42" }] },
  }),
  '{"type":"message","message":{"role":"assistant","content":[{"type":"think',
  JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "On it." },
      ],
    },
  }),
].join("\n")

test("a transcript import reads messages, skips torn lines, and never imports a line twice", () => {
  const read = readTranscript(transcript)
  expect(read.lines).toBe(5)
  expect(read.turns.map((turn) => turn.role)).toEqual(["user", "assistant"])
  expect(read.turns[0]?.text).toBe("take over ticket task-42")
  expect(read.turns[1]?.text).toBe("On it.")

  const first = chiefImport({ transcript: read, imported: 0 })
  expect(first.fresh).toBe(true)
  expect(first.imported).toBe(5)

  const again = chiefImport({ transcript: read, imported: first.imported })
  expect(again.fresh).toBe(false)
  expect(again.turns).toEqual([])

  // A session that appended while the chief slept adds exactly the tail.
  const grown = readTranscript(
    transcript +
      "\n" +
      JSON.stringify({ type: "message", message: { role: "user", content: "and push it" } }),
  )
  const tail = chiefImport({ transcript: grown, imported: first.imported })
  expect(tail.fresh).toBe(true)
  expect(tail.turns.map((turn) => turn.text)).toEqual(["and push it"])
  expect(tail.imported).toBe(6)
})

/* ---------------------------------------------------------------- the handoff boundary */

const plan = () =>
  handoffPlan({
    cwd: "/work/repo",
    session,
    mandate: "please take over\ntask task-1795906953111 is first",
    transcript: `/tmp/sessions/${session}.jsonl`,
    project: "tackle",
    worker: "node /work/tackle/scripts/factory-durable-worker.mjs",
    repo: "autotelic/tackle",
  })

test("a plan names the room, workstream, first ticket, transcript and notify target", () => {
  const planned = plan()
  expect(planned.room).toEqual({
    id: "repo",
    root: "/work/repo/.room",
    scope: "repo",
    repo: "autotelic/tackle",
  })
  expect(planned.workstream.id).toBe("repo")
  expect(planned.workstream.path).toBe("/work/repo/.room/repo/worktree")
  expect(planned.ticket).toBe("task-1795906953111")
  expect(planned.transcript).toBe(`/tmp/sessions/${session}.jsonl`)
  expect(planned.notify).toEqual({ session, transport: "board" })
  // Room-bound, not merely room-adjacent: the worker a pass runs is the room's guest, and it
  // names its root because `room run` would otherwise resolve `.room` against the pass cwd.
  expect(planned.worker.startsWith("room run --id repo --root /work/repo/.room -- ")).toBe(true)
  expect(planned.commands.map((command) => command[0])).toEqual([
    "room",
    "factory",
    "factory",
    "factory",
  ])
  expect(planned.commands[1]).toContain("--room")
  expect(planned.commands[1]).toContain("--notify")
  expect(planned.commands[1]).toContain("board")
})

test("a room root with a space survives the one command string a plan builds", () => {
  const planned = handoffPlan({
    cwd: "/work/my repo",
    session,
    mandate: "take over",
    project: "tackle",
    worker: "node worker.mjs",
  })
  expect(planned.worker).toBe(
    "room run --id my-repo --root '/work/my repo/.room' -- node worker.mjs",
  )
})

test("a mandate that names no ticket is handed over as itself, not as a guessed id", () => {
  expect(firstTicket("please take over")).toBeNull()
  const planned = handoffPlan({
    cwd: "/work/repo",
    session,
    mandate: "please take over",
    project: "tackle",
    worker: "node worker.mjs",
  })
  expect(planned.ticket).toBeNull()
  expect(planned.transcript).toBeNull()
})

test("apply refuses a plan this session never reported, an unconfirmed plan, and a foreign id", () => {
  expect(handoffApply({ plan: undefined, confirmed: true, planId: "x" })).toEqual({
    ok: false,
    reason:
      "no plan: call factory_handoff without `confirmed` first, read the plan back to the human, then call it with that plan's id and `confirmed: true`",
  })

  const planned = plan()
  const unconfirmed = handoffApply({ plan: planned, planId: planned.id })
  expect(unconfirmed.ok).toBe(false)
  if (unconfirmed.ok === false) expect(unconfirmed.reason).toContain("planned and not applied")

  const foreign = handoffApply({ plan: planned, planId: "some-other-plan", confirmed: true })
  expect(foreign.ok).toBe(false)
  if (foreign.ok === false) expect(foreign.reason).toContain("not the plan this session reported")
})

test("apply proceeds only for the reported plan, confirmed", () => {
  const planned = plan()
  const applied = handoffApply({ plan: planned, planId: planned.id, confirmed: true })
  expect(applied.ok).toBe(true)
  if (applied.ok === true) expect(applied.plan.id).toBe(planned.id)
})

test("the handoff record carries the mandate and where the conversation is", () => {
  const planned = plan()
  const h = home()
  const record = handoffRecord({ plan: planned, at })
  expect(record).toMatchObject({
    version: 1,
    session,
    transcript: planned.transcript,
    mandate: planned.mandate,
    ticket: "task-1795906953111",
    room: planned.room,
    workstream: planned.workstream,
  })
  const target = handoffFile({ session, home: h })
  mkdirSync(chiefDir({ session, home: h }), { recursive: true })
  writeFileSync(target, JSON.stringify(record, null, 2) + "\n")
  const written = JSON.parse(readFileSync(target, "utf8")) as { readonly mandate: string }
  expect(written.mandate).toBe(planned.mandate)
})
