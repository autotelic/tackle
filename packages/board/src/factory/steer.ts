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
import { appendFile, mkdir, readFile } from "node:fs/promises"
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
