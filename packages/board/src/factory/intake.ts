import { appendEvent, bounded, provenanceOf, type Event, type Provenance } from "./events.ts"

/**
 * Whether a brief asks for work a pass cannot produce.
 *
 * A pass edits files, writes tests and commits. Filing tickets, writing a PR body or commenting on
 * an issue is the chief's work: a brief whose deliverable is one of those produces `noWork`, and a
 * slot is spent learning what the roles already say. The signal is a ticket/PR verb with no code
 * noun and no path anywhere in the brief — a warning at queue time, never a refusal.
 */
const TICKET_VERB =
  /\b(?:file|filed|filing|create|open|raise|add)\b[^.;\n]{0,24}\b(?:ticket|tickets|issue|issues|task|tasks)\b/iu
const PR_VERB =
  /\b(?:update|edit|write|rewrite|comment on|post)\b[^.;\n]{0,24}\b(?:pr body|pull request body|pr description|comment|comments)\b/iu
const CODE_SHAPE =
  /\b(?:test|tests|spec|function|component|query|migration|schema|endpoint|route|handler|import|type|build|config|fix|fixes|implement|refactor|rename)\b|[\w.-]+\/[\w./-]+\.(?:ts|tsx|js|jsx|mjs|json|md|sql|ya?ml)/iu

/**
 * Whether a brief asks for gate work the build phase forbids.
 *
 * In build a pass may not run tests, lint, jig or joggle; a brief that asks for them no-works and
 * the slot is lost. Refusing the shape at queue time names the phase a human can change.
 */
const GATE_WORK =
  /\b(?:pnpm\s+(?:test|lint)|npm\s+test|run the (?:tests|suite)|jig\s+check|joggle|spec-check|policy[- ]snapshots?|read CI|check CI)\b/iu

export const briefNeedsGates = (text: string): boolean => GATE_WORK.test(text)

/**
 * Whether a brief asked the pass NOT to change anything.
 *
 * A report-only brief is a pass that was ASKED not to commit, which is not a pass that failed to
 * commit: recording it as failed no-work left the event pending and re-dispatched it forever.
 */
const REPORT_ONLY =
  /\b(?:report[- ]only|do not (?:change|edit|commit|modify)|no (?:code )?change|fix nothing|read[- ]only pass|investigate and report)\b/iu

export const briefIsReportOnly = (text: string): boolean => REPORT_ONLY.test(text)

export const briefNotCodeShaped = (text: string): boolean =>
  (TICKET_VERB.test(text) || PR_VERB.test(text)) && !CODE_SHAPE.test(text)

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

/** A ticket identifier as a brief writes it: AUT-524, TAC-15, ENG-7. */
const TICKET = /\b[A-Z][A-Z0-9]*-[0-9]+\b/gu
/** The words a brief uses when it is pointing at another ticket rather than asking for it. */
const REFERENCE_WORD = /\b(?:see|supersedes|superseded by|per|fixes|replaces)\b/iu

/**
 * Characters that sit inside a reference: backticks, quotes, or parentheses.
 *
 * A brief that says 'AUT-557 replaces the literal that AUT-556 left behind' is naming one
 * ticket and pointing at another; refusing the pointer pushes the author into prose, and the
 * ticket link disappears. Marking the spans is cheaper than parsing the sentence.
 */
const referenceSpans = (text: string): ReadonlyArray<readonly [number, number]> => {
  const spans: Array<readonly [number, number]> = []
  for (const [open, close] of [
    ["`", "`"],
    ['"', '"'],
    ["'", "'"],
    ["(", ")"],
  ] as ReadonlyArray<readonly [string, string]>) {
    let from = text.indexOf(open)
    while (from !== -1) {
      const to = text.indexOf(close, from + 1)
      if (to === -1) break
      spans.push([from, to] as const)
      from = text.indexOf(open, to + 1)
    }
  }
  return spans
}

/**
 * The identifiers a brief names as work, beyond its first.
 *
 * The first identifier is the ticket. A later one is a reference when it is quoted, bracketed,
 * or introduced by a word like 'see'; anything else is a second job in one pass's budget, and
 * is returned here so the caller can refuse it by name.
 */
export const secondTickets = (text: string): ReadonlyArray<string> => {
  const spans = referenceSpans(text)
  const inside = (at: number, end: number): boolean =>
    spans.some(([from, to]) => at >= from && end <= to)
  const found: Array<{ readonly id: string; readonly at: number; readonly end: number }> = []
  for (const match of text.matchAll(TICKET)) {
    const at = match.index ?? 0
    found.push({ id: match[0], at, end: at + match[0].length })
  }
  const [work] = found
  if (work === undefined) return []
  const refused: Array<string> = []
  for (const ticket of found.slice(1)) {
    if (ticket.id === work.id) continue
    if (inside(ticket.at, ticket.end)) continue
    // Clause-scoped: 'AUT-557 replaces the literal that AUT-556 left behind' points at AUT-556,
    // while 'AUT-557 replaces the literal. Also close AUT-531.' asks for a second ticket.
    const clauseStart = Math.max(
      0,
      ...[".", ";", ":", "!", "?", "\n"].map((stop) => text.lastIndexOf(stop, ticket.at - 1) + 1),
    )
    if (REFERENCE_WORD.test(text.slice(clauseStart, ticket.at))) continue
    if (!refused.includes(ticket.id)) refused.push(ticket.id)
  }
  return refused
}

/** Every distinct identifier a brief names, in reading order: the work, then the rest. */
export const namedTickets = (text: string): ReadonlyArray<string> => {
  const seen: Array<string> = []
  for (const match of text.matchAll(TICKET)) {
    if (!seen.includes(match[0])) seen.push(match[0])
  }
  return seen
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
