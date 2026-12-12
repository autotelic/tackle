/**
 * The continuity note a pass starts from.
 *
 * The conversation persists in one durable journal per workstream (ADR 0023, ADR 0028), so the
 * note is not the transcript: it is the pass's contract. It is seeded at pass start from the
 * pending ticket/event, the last commit and the previous receipt, and it lives beside the
 * worktree. The worker may update it with what it learned; a pass that only reads leaves it
 * behind for the next one.
 *
 * The note is reseeded at every pass, because its first section is the pass's contract: the
 * event this pass is about to work. Leaving a previous pass's ticket in place let a worker redo
 * the last event while a new one waited (pass 121's README replacement was committed again as
 * pass 124). Only the worker's "What I learned" section is carried forward.
 */
import { spawnSync } from "node:child_process"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { normalizeContractText } from "./commit.ts"
import type { Event } from "./events.ts"
import { factoryHome, type Workstream } from "./store.ts"

/** The default ceiling for a handoff, in characters. Kept small: the note is a pointer. */
export const passHandoffLimit = 600

/** What the previous receipt says that the continuity note still needs to know. */
export interface PassHandoffInput {
  readonly pass: number
  readonly status: string
  readonly phase?: string | undefined
  readonly exit?: number | undefined
  readonly commit?: string | undefined
  readonly events?: ReadonlyArray<string> | undefined
}

/**
 * One line about the pass before this one, bounded to {@link passHandoffLimit} characters.
 *
 * @param input - the previous pass's receipt fields.
 * @returns the handoff text, or undefined when there is nothing worth carrying.
 */
export const passHandoff = (input: PassHandoffInput): string | undefined => {
  const facts = [
    "pass " + String(input.pass) + ": status " + input.status,
    input.exit === undefined ? undefined : "exit " + String(input.exit),
    input.phase === undefined ? undefined : "phase " + input.phase,
    input.commit === undefined ? undefined : "commit " + input.commit.slice(0, 12),
    (input.events ?? []).length === 0 ? undefined : "events " + (input.events ?? []).join(", "),
  ].filter((fact): fact is string => fact !== undefined)
  const line = facts.join("; ")
  if (line === "") return undefined
  return line.length > passHandoffLimit ? line.slice(0, passHandoffLimit) + "…" : line
}

/** Where a pass reads its continuity note: the room projection when bound, the home otherwise. */
export const continuityFile = (input: {
  readonly id: string
  readonly room?: Workstream["room"]
  readonly home?: string | undefined
}): string =>
  input.room === undefined
    ? join(input.home ?? factoryHome(), "continuity", input.id + ".md")
    : join(input.room.root, input.room.id, "continuity", input.id + ".md")

const lastCommit = (path: string): string => {
  const result = spawnSync("git", ["-C", path, "log", "-1", "--format=%h %s"], {
    encoding: "utf8",
  })
  return result.status === 0 ? result.stdout.trim() : ""
}

/**
 * Seed the continuity note for this pass when it is absent.
 *
 * @param input - the workstream, its pending events, the previous receipt's handoff, and the
 *   pass number.
 * @returns the path the pass was told to read.
 */
export const seedContinuity = async (input: {
  readonly record: Workstream
  readonly events: ReadonlyArray<Event>
  readonly handoff?: string | undefined
  readonly pass: number
  readonly path: string
  readonly home?: string | undefined
}): Promise<string> => {
  const file = continuityFile({ id: input.record.id, room: input.record.room, home: input.home })
  // The host copy is the operator's view and the room copy is the worker's; both must name the
  // same pass, or an operator reading one and a worker reading the other disagree about work.
  const hostFile = join(input.home ?? factoryHome(), "continuity", input.record.id + ".md")
  // Two writers, one reader. The worker reads the room projection; an operator may write the
  // host copy. Five passes re-read a stale decision because a chief wrote the file no pass opens.
  // Read both, prefer the newer learned section, and say so when they disagree.
  const existing = await readFile(file, "utf8").catch(() => undefined)
  const host =
    file === hostFile ? undefined : await readFile(hostFile, "utf8").catch(() => undefined)
  const stamp = async (path: string): Promise<number> =>
    await stat(path)
      .then((info) => info.mtimeMs)
      .catch(() => -1)
  await mkdir(dirname(hostFile), { recursive: true, mode: 0o700 })
  if (file !== hostFile) await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const commit = lastCommit(input.path)
  const tickets =
    input.events.length === 0
      ? ["- none queued"]
      : input.events.map(
          (event) =>
            "- " +
            event.kind +
            " " +
            event.id +
            ": " +
            normalizeContractText(JSON.stringify(event.payload)),
        )
  const marker = "## What I learned\n"
  const learnedAt = existing === undefined ? -1 : existing.indexOf(marker)
  // Only the worker's own section is carried forward. An arbitrary old note (including one a
  // human edited by hand) is not a learned section and must not outrank this pass's event.
  const learnedFrom = async (text: string | undefined): Promise<string> => {
    const at = text === undefined ? -1 : text.indexOf(marker)
    return at === -1 || text === undefined ? "" : text.slice(at + marker.length).trim()
  }
  const roomLearned = await learnedFrom(existing)
  const hostLearned = await learnedFrom(host)
  if (host !== undefined && roomLearned !== "" && hostLearned !== "" && roomLearned !== hostLearned)
    console.log(
      "factory: " +
        input.record.id +
        " continuity conflict: " +
        file +
        " and " +
        hostFile +
        " differ; the pass reads " +
        file,
    )
  const learned =
    hostLearned !== "" && (await stamp(hostFile)) > (await stamp(file)) ? hostLearned : roomLearned
  const heading =
    input.events.length === 1 ? "## THIS PASS — " + input.events[0]!.id : "## THIS PASS"
  const text = [
    "# Continuity — " + input.record.id + " (pass " + String(input.pass) + ")",
    "",
    "Read this note only. Do not read /tmp pass dumps or /room/durable transcripts;",
    "they are the transcript this note replaces.",
    "",
    ...(input.record.phase === "build"
      ? [
          "## WRITE FIRST",
          "If THIS PASS names a file to create or edit, your first tool call must be that write.",
          "Do not run git, ls, find, grep, or open an exemplar before it; the contract is below.",
          "After the write you may read at most two files.",
          "",
        ]
      : []),
    heading,
    ...tickets,
    "",
    "## Last commit",
    commit === "" ? "(none)" : commit,
    "",
    "## Previous receipt",
    input.handoff === undefined ? "(first pass: no previous receipt)" : input.handoff,
    "",
    "## What I learned",
    learned === ""
      ? "(the worker may add what it learned and the exact next edit before it stops)"
      : learned,
    "",
  ].join("\n")
  await writeFile(file, text)
  if (file !== hostFile) await writeFile(hostFile, text)
  return file
}
