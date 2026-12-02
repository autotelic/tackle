import { appendEvent, bounded, provenanceOf, type Event, type Provenance } from "./events.ts"

/**
 * Read a conversational bullet list into items.
 *
 * A human (or the chief relaying one) writes "- fix the retry", "1. fix the retry" or a bare line;
 * the marker is prose, not part of the work, so it is not the item's title.
 */
export const parseBullets = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .map((line) => line.replace(/^(?:[-*•]|\d+[.)])\s+/, ""))
    .filter((line) => line !== "")

/**
 * A stable identity for one list item.
 *
 * Two people who say the same thing queue one item, not two: the slug is the ref and the key, so a
 * re-sent list is a no-op. Identity is the words, not the position — reordering the list does not
 * queue it again.
 */
export const slugOf = (text: string): string => {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug === "" ? "item" : slug.slice(0, 80)
}

/**
 * Queue a list of tasks in one action.
 *
 * Each item becomes an ordinary `task` event with `chat` provenance, so it is drained by the same
 * pass boundary as a Linear issue; the driver is a source, not a separate runtime. Items that the
 * log already holds — by id or by provenance key — are reported, not appended.
 */
export const queueTasks = async (input: {
  readonly id: string
  readonly at: string
  readonly items: ReadonlyArray<string>
  /** A brief is one event, not one event per line; a list is split only when the caller asks. */
  readonly whole?: boolean | undefined
  readonly source?: Provenance["source"] | undefined
  readonly home?: string | undefined
}): Promise<{ readonly queued: ReadonlyArray<string>; readonly known: ReadonlyArray<string> }> => {
  const source = input.source ?? "chat"
  const queued: Array<string> = []
  const known: Array<string> = []
  for (const raw of input.items) {
    // The caller may pass a list line rather than a bare title. The marker is prose, so it is
    // removed here as well as in `parseBullets`; a line given twice in one item queues once.
    const pieces = input.whole === true ? [raw] : parseBullets(raw)
    for (const item of pieces) {
      const title = bounded(item)
      if (title === "") continue
      const ref = slugOf(title)
      const event: Event = {
        id: source + ":" + ref,
        kind: "task",
        at: input.at,
        payload: { task: item, source, ref },
        status: "pending",
        provenance: provenanceOf({ source, ref, title, evidence: "" }),
      }
      const appended = await appendEvent({
        id: input.id,
        event,
        ...(input.home === undefined ? {} : { home: input.home }),
      })
      if (appended) queued.push(event.id)
      else if (!known.includes(event.id)) known.push(event.id)
    }
  }
  return { queued, known }
}
