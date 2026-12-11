import { type RunSessionOptions, runSession, type SessionOutcome } from './session.ts'

/**
 * The harness seam.
 *
 * A harness runs one conversation turn and stops at a terminal state; the loop, budgets and
 * receipts are the kernel's. This is the shape that can later be provided by `AI.Harness` without
 * the kernel learning a second vocabulary.
 */
export interface Harness {
  readonly run: (options: RunSessionOptions) => Promise<SessionOutcome>
}

/** The kernel's contract: 0 completed, 1 failed, 2 blocked-on-human. */
export const exitCodeOf = (outcome: SessionOutcome): 0 | 1 | 2 =>
  outcome.terminal === 'completed' ? 0 : outcome.terminal === 'blocked-on-human' ? 2 : 1

export const treadleHarness = (
  deps: { readonly runSession?: typeof runSession } = {},
): Harness => ({
  run: (options) => (deps.runSession ?? runSession)(options),
})
