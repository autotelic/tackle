/**
 * One supervisor per machine, instead of five cron jobs per loop.
 *
 * The loops used to be supervised by a watchdog (5 min), a maintenance job
 * (hourly), a pr-doctor (5 min), a conformance job (15 min) and an answerer
 * (60 s) — five independent clocks reading five differently-aged copies of the
 * same tracker, each holding its own notion of "already handled". That is a
 * coordination system pretending to be a set of timers, and it failed twice in
 * ways only coordination can fail: a loop ran for two days with every supervisor
 * unloaded and nothing said so, and a requeue/kick cycle repeated all night
 * because no single actor could see it had already happened.
 *
 * This file is the judgement half, kept pure so it can be replayed against a
 * recorded tick. The rule: the supervisor asks the loop what it is doing (the
 * same facts `pnpm status` prints) instead of inferring it from files, and the
 * only actions are start/stop/restart/maintain — the queue decisions stay with
 * the loop and its maintenance.
 */

export type LoopSpec = {
  /** Journal and log name, and the key in the supervisor's state file. */
  name: string
  /** The loop target clone (`--repo`). */
  repo: string
  /** `loop.config.ts`; defaults to `<repo>/loop.config.ts`. */
  config?: string
  /**
   * Whether this loop should be running. Durable and explicit: absence from the
   * machine is not a decision, and a supervisor that guesses is how a stopped
   * loop gets restarted at 06:05 six weeks later.
   */
  desired?: boolean
  channel?: 'terminal' | 'telepi'
}

export type SupervisorConfig = {
  /** Default 60. One clock for every loop on the machine. */
  tickSeconds?: number
  /** Restart attempts without progress before escalating to a human. Default 2. */
  strikesBeforeEscalate?: number
  /** Run stack maintenance while the loop is not running. Default true. */
  maintainWhenDown?: boolean
  loops: LoopSpec[]
}

/** The facts the supervisor reads for one loop — the same ones `status` prints. */
export type LoopFacts = {
  desired: boolean
  /** The loop process (its lock pid) is alive. */
  running: boolean
  /** The tracker could not be read. Never "drained". */
  trackerError?: string
  /** Newest session-log write. */
  lastSessionMs: number | null
  /** Ready tickets whose blockers are all done. */
  actionable: number
  /** Tickets in `working`. */
  working: number
  /** Everything not done: ready + working + parked + review. 0 = a truly empty board. */
  unfinished: number
  pendingQuestionAgeMin: number | null
  /** Age of an outstanding tool call, when the newest event is a tool start. */
  stuckToolMinutes: number | null
  /** Consecutive restarts with no session activity since; from the state file. */
  strikes: number
}

export type Verdict =
  | 'stopped'
  | 'unavailable'
  | 'down'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'stuck-tool'
  | 'dead-man'
  | 'stalled'
  | 'drained'
  | 'blocked'
  | 'idle'

export type Action = 'start' | 'stop' | 'restart' | 'maintain' | 'hold' | 'escalate'

export type Decision = {
  verdict: Verdict
  reason: string
  action: Action
  idleMinutes: number | null
  /** True when the decision is worth a notification (a transition, not a repeat). */
  notify: boolean
}

export const DEFAULT_TICK_SECONDS = 60
export const DEFAULT_STRIKES = 2
/** A pass writes to its session log continuously; below this a pass is live. */
export const ACTIVE_WINDOW_MIN = 4
/** Aimless idling with work ready. */
export const STALL_MINUTES = 12
/** Silence with unfinished work and nothing pending is a lie in the accounting. */
export const DEAD_MAN_MINUTES = 90
/** An outstanding tool call this old is hung, not slow. */
export const STUCK_TOOL_MINUTES = 10
/** A question younger than its own timeout is the loop working as designed. */
export const QUESTION_TIMEOUT_MIN = 35

/**
 * What to do, given the facts. Pure: no clocks, no writes, no spawning.
 *
 * Order matters: "should not be running" beats every diagnostic, an unreadable
 * tracker beats "nothing to do", and a live pass beats every stall heuristic
 * (a session log mtime is the only trustworthy liveness signal — a tracker's
 * `working` state is sticky and clears on PR-open, not on pass end).
 */
export function decide(
  facts: LoopFacts,
  options?: { maxStrikes?: number; now?: number },
): Decision {
  const maxStrikes = options?.maxStrikes ?? DEFAULT_STRIKES
  const now = options?.now ?? Date.now()
  const idleMinutes = facts.lastSessionMs === null ? null : (now - facts.lastSessionMs) / 60_000
  const base = { idleMinutes }

  if (!facts.desired) {
    return {
      ...base,
      verdict: 'stopped',
      action: facts.running ? 'stop' : 'hold',
      reason: facts.running ? 'not desired; stopping' : 'not desired',
      notify: false,
    }
  }
  if (facts.trackerError !== undefined) {
    // "Errors are not empty": an outage is not a drained board, and a restart
    // cannot fix it. Hold, and say so once.
    return {
      ...base,
      verdict: 'unavailable',
      action: 'hold',
      reason: `tracker unavailable — ${facts.trackerError}`,
      notify: true,
    }
  }
  if (!facts.running) {
    return {
      ...base,
      verdict: 'down',
      action: 'start',
      reason:
        facts.strikes >= maxStrikes ? `not running after ${facts.strikes} restarts` : 'not running',
      notify: true,
    }
  }
  if (idleMinutes !== null && idleMinutes < ACTIVE_WINDOW_MIN) {
    return {
      ...base,
      verdict: 'running',
      action: 'hold',
      reason:
        `session activity ${idleMinutes.toFixed(1)} min ago` +
        (facts.working > 0 ? ` (${facts.working} ticket(s) working)` : ''),
      notify: false,
    }
  }
  if (facts.pendingQuestionAgeMin !== null && facts.pendingQuestionAgeMin < QUESTION_TIMEOUT_MIN) {
    return {
      ...base,
      verdict: 'waiting',
      action: 'hold',
      reason: `waiting on an answer (${Math.round(facts.pendingQuestionAgeMin)} min old)`,
      notify: false,
    }
  }
  if (facts.stuckToolMinutes !== null && facts.stuckToolMinutes >= STUCK_TOOL_MINUTES) {
    return {
      ...base,
      verdict: 'stuck-tool',
      action: facts.strikes >= maxStrikes ? 'escalate' : 'restart',
      reason: `an outstanding tool call is ${Math.round(facts.stuckToolMinutes)} min old`,
      notify: true,
    }
  }
  if (
    facts.actionable === 0 &&
    facts.unfinished > 0 &&
    facts.pendingQuestionAgeMin === null &&
    idleMinutes !== null &&
    idleMinutes >= DEAD_MAN_MINUTES
  ) {
    return {
      ...base,
      verdict: 'dead-man',
      action: facts.strikes >= maxStrikes ? 'escalate' : 'restart',
      reason:
        `alive but silent for ${Math.round(idleMinutes)} min with ${facts.unfinished} ` +
        'unfinished ticket(s) and no pending question — the state accounting and reality disagree',
      notify: true,
    }
  }
  if (facts.actionable > 0 && idleMinutes !== null && idleMinutes >= STALL_MINUTES) {
    return {
      ...base,
      verdict: 'stalled',
      action: facts.strikes >= maxStrikes ? 'escalate' : 'restart',
      reason:
        `${facts.actionable} actionable ticket(s), nothing running, no session activity for ` +
        `${Math.round(idleMinutes)} min`,
      notify: true,
    }
  }
  if (facts.actionable === 0) {
    return {
      ...base,
      verdict: facts.pendingQuestionAgeMin === null ? 'drained' : 'blocked',
      action: 'maintain',
      reason:
        facts.pendingQuestionAgeMin === null
          ? 'no actionable ticket: the queue is drained or blocked'
          : 'no actionable ticket, and an unanswered question is past its timeout',
      notify: false,
    }
  }
  return {
    ...base,
    verdict: 'idle',
    action: 'hold',
    reason: `${facts.actionable} actionable ticket(s); last activity ${
      idleMinutes === null ? 'never' : `${Math.round(idleMinutes)} min ago`
    }`,
    notify: false,
  }
}

/** A verdict worth journalling even when nothing is acted on. */
export function needsAttention(decision: Decision): boolean {
  return (
    decision.action === 'start' ||
    decision.action === 'restart' ||
    decision.action === 'stop' ||
    decision.action === 'escalate' ||
    decision.verdict === 'unavailable'
  )
}
