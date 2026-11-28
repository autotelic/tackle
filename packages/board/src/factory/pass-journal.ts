/**
 * The durable journal a pass opens, and the small checkpoint the next pass may carry.
 *
 * A Pi Durable journal is a conversation: every turn of every pass is replayed into the model
 * request the next pass makes. One journal per workstream therefore grows without bound, and a
 * room-bound worker pays for it twice — the transcript crosses the guest bridge on each model
 * call, and the guest's V8 CPU budget is what runs out first. The fix is a journal per pass, so
 * a pass starts from its own prompt rather than from the whole history of the workstream.
 *
 * The factory receipt stays the pass record (ADR 0009). The handoff below is a summary of the
 * previous receipt, not a transcript: it is what a fresh conversation is told about the pass
 * before it, and it is bounded so it can never become the problem it replaces.
 */

/** The default ceiling for a handoff, in characters. Kept small on purpose; see above. */
export const passHandoffLimit = 600

/** A journal name may not escape the durable directory or confuse a storage suffix. */
const safeName = (text: string): string => {
  const cleaned = text.replaceAll(/[^A-Za-z0-9._-]/gu, "-").replaceAll(/^[.-]+/gu, "")
  return cleaned === "" ? "unknown" : cleaned
}

/**
 * The durable journal key for one pass: `<workstream>.pass-<n>`.
 *
 * The key is a function of the pass number, so a replayed pass finds the journal it wrote
 * (crash resume inside a pass is preserved) and the next pass gets a fresh one.
 *
 * @param input - the workstream id and the pass number.
 * @returns the journal key, without a storage suffix.
 */
export const passJournalKey = (input: {
  readonly workstream: string
  readonly pass: number
}): string => safeName(input.workstream) + ".pass-" + String(input.pass)

/** What the previous receipt says that a fresh conversation still needs to know. */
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
 * Absent is nothing to say: a first pass has no previous receipt, and a handoff with no facts
 * would only spend the budget it is trying to save.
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
