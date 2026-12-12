/**
 * Steering: a human's additive note to a pass that is already running.
 *
 * A queued event is the wrong shape for "try the refusal path first" — the kernel consumes
 * events at pass boundaries, so an event-shaped note only lands on the next pass. A steer is
 * prose in a live surface (`docs/factory-loop.md` §3): additive, unfenced, and cheap to be
 * wrong, because the lease still holds the pen. It is therefore a file the worker reads while
 * it runs, not a record the kernel schedules.
 *
 * The canonical note lives under `~/.factory/steer/<workstream>.md`, outside the governed repo.
 * A room-bound pass reads the same note through the room's own state directory, because the
 * guest cannot see the host factory home; `appendSteer` writes the room projection in the same
 * act, so both paths name the same note.
 */
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { factoryHome, type RoomBinding } from "./store.ts"

/** The directory holding steering notes, outside the governed repository. */
export const steerDir = (home: string = factoryHome()): string => join(home, "steer")

/** The one steering note for a workstream. */
export const steerFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(steerDir(input.home ?? factoryHome()), input.id + ".md")

/**
 * The room-bound projection of a workstream's steering note.
 *
 * The room's state directory is mounted at `/room` in the guest, so the worker sees this path
 * as `/room/steer/<id>.md`. It is the same note, projected where the guest can read it.
 */
export const roomSteerFile = (input: { readonly id: string; readonly room: RoomBinding }): string =>
  join(input.room.root, input.room.id, "steer", input.id + ".md")

/** One actor/timestamped steering note. */
export interface SteerNote {
  readonly at: string
  readonly by: string
  readonly text: string
}

/** The text one note appends; the heading is only for a file that does not exist yet. */
const noteText = (input: {
  readonly id: string
  readonly note: SteerNote
  readonly fresh: boolean
}): string => {
  const heading = input.fresh ? "# Steering — " + input.id + "\n" : ""
  return (
    heading +
    "\n## " +
    input.note.at +
    " — " +
    input.note.by +
    "\n\n" +
    input.note.text.trim() +
    "\n"
  )
}

const appendTo = async (input: {
  readonly path: string
  readonly id: string
  readonly note: SteerNote
}): Promise<void> => {
  await mkdir(dirname(input.path), { recursive: true, mode: 0o700 })
  const existing = await readFile(input.path, "utf8").catch(() => undefined)
  await appendFile(
    input.path,
    noteText({ id: input.id, note: input.note, fresh: existing === undefined }),
  )
}

/**
 * Append one steering note to the workstream's canonical file and, when the workstream is
 * bound, to the room projection the guest reads.
 *
 * @param input - the workstream, the note, and optionally its room and factory home.
 * @returns nothing; a steer is not a state transition.
 */
export const appendSteer = async (input: {
  readonly id: string
  readonly note: SteerNote
  readonly room?: RoomBinding | undefined
  readonly home?: string | undefined
}): Promise<void> => {
  await appendTo({
    path: steerFile({ id: input.id, home: input.home }),
    id: input.id,
    note: input.note,
  })
  // A pass reads a SCOPED file (see scopeSteer). A steer written while that pass runs must reach
  // it, or steering would only work before the pass starts — which is when nobody knows enough.
  const directory = join(input.home ?? factoryHome(), "steer")
  const scopes = await readdir(directory).catch(() => [] as Array<string>)
  for (const name of scopes) {
    if (!name.startsWith(input.id + "-p") || !name.endsWith(".md")) continue
    await appendTo({ path: join(directory, name), id: input.id, note: input.note })
  }
  if (input.room !== undefined)
    await appendTo({
      path: roomSteerFile({ id: input.id, room: input.room }),
      id: input.id,
      note: input.note,
    })
}

/** Read a workstream's steering note, or undefined when no human has steered it. */
export const readSteer = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<string | undefined> =>
  readFile(steerFile({ id: input.id, home: input.home }), "utf8").catch(() => undefined)

/** The separator between a section's instant and its actor, as `noteText` writes it. */
const dash = " — "

/**
 * Parse a steering note file back into the notes it holds.
 *
 * The file is a live surface a human may also edit by hand, so a section that does not open
 * with `<at> — <by>` is skipped rather than thrown: one malformed note is not a reason to
 * lose the attribution of the others.
 *
 * @param text - the note file's contents.
 * @returns the notes in the order they were written.
 */
export const steerNotes = (text: string): ReadonlyArray<SteerNote> => {
  const notes: Array<SteerNote> = []
  let head: { readonly at: string; readonly by: string; readonly lines: Array<string> } | undefined
  const flush = (): void => {
    if (head === undefined) return
    const body = head.lines.join("\n").trim()
    if (body !== "") notes.push({ at: head.at, by: head.by, text: body })
    head = undefined
  }
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      flush()
      const heading = line.slice(3).trim()
      const cut = heading.indexOf(dash)
      if (cut > 0)
        head = {
          at: heading.slice(0, cut).trim(),
          by: heading.slice(cut + dash.length).trim(),
          lines: [],
        }
      continue
    }
    if (line.startsWith("# ")) continue
    if (head !== undefined) head.lines.push(line)
  }
  flush()
  return notes
}

/** The file one pass reads: the canonical note's fresh sections, and nothing older. */
export const steerPassFile = (input: {
  readonly id: string
  readonly pass: number
  readonly home?: string | undefined
}): string =>
  join(input.home ?? factoryHome(), "steer", input.id + "-p" + String(input.pass) + ".md")

/**
 * Write the steer a pass is allowed to see.
 *
 * A steer used to be replayed into every later pass: three notes from 2026-11-29 — "This pass:
 * AUT-496 … ONLY", "do not read tools/ui-catalog" — were handed to a December pass whose brief
 * needed exactly those files, and the pass could not be executed. A note is instruction for the
 * pass it was written under, so the scoped file carries only sections appended since the previous
 * pass ended, and the count of what was withheld is reported rather than hidden.
 */
export const scopeSteer = async (input: {
  readonly id: string
  readonly pass: number
  readonly since: string
  readonly home?: string | undefined
}): Promise<{ readonly path: string; readonly kept: number; readonly stale: number }> => {
  const text = await readSteer(input)
  const notes = text === undefined ? [] : steerNotes(text)
  const fresh = notes.filter((note) => Date.parse(note.at) >= Date.parse(input.since))
  const path = steerPassFile(input)
  if (text === undefined || notes.length === 0) return { path: steerFile(input), kept: 0, stale: 0 }
  const heading = "# Steering — " + input.id + " (pass " + String(input.pass) + ")\n"
  const body = fresh.map((note) => noteText({ id: input.id, note, fresh: false })).join("")
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, (fresh.length === 0 ? heading : "") + body)
  return { path, kept: fresh.length, stale: notes.length - fresh.length }
}

/** How many notes a receipt quotes, and how much of each; a receipt stays small. */
const attributedNotes = 5
const attributedChars = 500

/**
 * The steering notes a pass was working under, bounded for the pass record.
 *
 * A steer is additive and unfenced (`docs/factory-loop.md` §3), so a later review cannot know
 * why a change exists unless the pass quotes what it was told. The receipt is the pass record
 * (ADR 0009), so the kernel writes the last few notes into it — truncated, because a receipt
 * must not grow with the length of a human's prose.
 *
 * @param input - the workstream and optional factory home.
 * @returns the notes in effect, oldest first; empty when no human has steered this workstream.
 */
export const steerAttribution = async (input: {
  readonly id: string
  readonly home?: string | undefined
  /** The scoped file the pass was given, when it differs from the workstream's note. */
  readonly path?: string | undefined
}): Promise<ReadonlyArray<SteerNote>> => {
  const text =
    input.path === undefined
      ? await readSteer(input)
      : await readFile(input.path, "utf8").catch(() => undefined)
  if (text === undefined) return []
  return steerNotes(text)
    .slice(-attributedNotes)
    .map((note) => ({ ...note, text: note.text.slice(0, attributedChars) }))
}
