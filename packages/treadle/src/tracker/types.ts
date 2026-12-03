/**
 * The tracker seam (#17): the queue is a provider, the journal is the loop's own.
 *
 * `provider-contract.md` holds the semantics (queue vs journal, effective state,
 * precedence, receipt projection). This file holds the operations a provider
 * implements. The rule the types carry: a provider that cannot see its queue
 * **throws** `TrackerUnavailable`; it never returns an empty list, because an
 * empty list means "nothing to do" and an outage is not that.
 *
 * Identity: `displayId` is the human key (`AUT-320`, `16`) and the only thing
 * artifact names derive from. `id` is the provider's stable internal key.
 * `branch` and `slug` are frozen when the loop first names an issue, so a
 * provider renaming its display id cannot orphan a branch or a log dir.
 */
import type { Receipt } from '../receipt.ts'

export type State = 'ready' | 'working' | 'parked' | 'review' | 'done' | 'draft'

/** Why an issue is out of the queue. `provider-contract.md` §5.5: downstream jobs act on it. */
export type ParkReason =
  | 'budget'
  | 'stalled'
  | 'no-rule'
  | 'conflict'
  | 'harness-red'
  | 'conformance'
  | 'awaiting-human'

export type Issue = {
  /**
   * Numeric ordering key. Equal to `displayId` when that is numeric; 0 when it
   * is not (Linear's `AUT-320`). Never used as an identity — see `displayId`.
   */
  number: number
  /** The human key: `AUT-320`, `42`, `16`. Artifact names derive from this. */
  displayId?: string
  /** The branch this issue works on (`loop/16`, `loop/aut-320`); frozen. */
  branch?: string
  /** The journal directory name (`016`, `aut-320`); frozen. */
  slug?: string
  title: string
  body: string
  /**
   * Stacked-PR base (#17): undefined → the repo's default branch; a number or a
   * display id (`AUT-305` / `5`) → that issue's branch; any other string → a ref.
   */
  base?: number | string
  blockedBy?: { nodes: { number: number; state: string }[]; totalCount: number }
}

/** The handle a provider is addressed by: the human key, as a string. */
export type IssueHandle = string

export const issueHandle = (issue: Issue): IssueHandle => issue.displayId ?? String(issue.number)
export const issueBranch = (issue: Issue): string => issue.branch ?? `loop/${issueHandle(issue)}`
export const issueSlug = (issue: Issue): string =>
  issue.slug ?? String(issue.number).padStart(3, '0')
/** `#AUT-320` / `#16` for a notice. */
export const issueLabel = (issue: Issue): string => `#${issueHandle(issue)}`

export type Scope = {
  /** Linear project id or slug (P-AUT-130). */
  project?: string
  /** Extra provider-side filter (labels for GitHub/markdown). */
  labels?: string[]
  /** markdown: the tracker directory. */
  dir?: string
}

export type Transition =
  | { to: 'working'; from?: 'ready' }
  | { to: 'ready'; from?: 'working' | 'parked' }
  | { to: 'parked'; from?: 'working'; reason: ParkReason }
  /** A PR opened: the honest "in review" (clear the queue state, or set AWAITING REVIEW). */
  | { to: 'review' }
  | { to: 'done'; evidence: 'merge' }

export type TransitionResult =
  | { ok: true }
  /** Compare-and-swap lost: re-read, re-decide (contract §5.3). */
  | { ok: false; reason: 'conflict'; current: State | null }
  /** The provider cannot express this transition (e.g. no review state). */
  | { ok: false; reason: 'unsupported'; detail: string }

/** The provider is unreachable or unreadable. Never conflated with an empty queue. */
export class TrackerUnavailable extends Error {
  override readonly name = 'TrackerUnavailable'
  readonly provider: string
  readonly detail: string
  constructor(provider: string, detail: string, cause?: unknown) {
    super(`${provider} tracker unavailable: ${detail}`)
    this.provider = provider
    this.detail = detail
    if (cause !== undefined) this.cause = cause
  }
}

export type TrackerAdapter = {
  readonly kind: 'github' | 'markdown' | 'linear'
  /** What the provider can do, so the engine degrades explicitly rather than guessing. */
  readonly supports: {
    /** Prose notes can be read back into the session prompt. */
    notes: boolean
    /** Blockers are provider relations, not a body convention. */
    nativeBlockers: boolean
    /** The provider has a state for "PR open, awaiting review". */
    reviewState: boolean
  }

  /** The queue. Throws TrackerUnavailable; never returns [] for an outage. */
  listReady(): Promise<Issue[]>
  listWorking(): Promise<Issue[]>
  /** Every issue in scope, with its state — maintenance and status read this. */
  listAll(): Promise<(Issue & { state: State | null })[]>

  read(handle: IssueHandle): Promise<Issue | null>
  state(handle: IssueHandle): Promise<State | null | 'missing'>

  transition(t: Transition, handle: IssueHandle): Promise<TransitionResult>
  /** A note on the issue: park summary, conflict briefing, operator answer. */
  note(handle: IssueHandle, body: string): Promise<void>
  issueUrl(handle: IssueHandle): Promise<string | null>

  // ── the journal (contract §2/§6) ──────────────────────────────────────
  // Receipts are engine state and are read back for resume and budgets. Where
  // they live is the adapter's business; the Linear adapter uses a local
  // markdown journal so the JSON envelope never round-trips an API.
  readReceipts(handle: IssueHandle): Promise<Receipt[]>
  recordPass(handle: IssueHandle, receiptBody: string): Promise<void>
  resetBudget(handle: IssueHandle): Promise<void>
  notes(handle: IssueHandle, limit: number): Promise<{ at: string; body: string }[]>
}
