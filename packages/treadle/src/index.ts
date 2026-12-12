/**
 * The harness seam, as the factory consumes it.
 *
 * The loop, budgets and receipts belong to the kernel; treadle runs one session turn and stops at
 * a terminal state. Exporting the seam as a package is what lets the kernel call it in-process
 * instead of spawning `run-session.ts`.
 */
export { exitCodeOf, type Harness, treadleHarness } from './Harness.ts'
export { createHumanChannel, type HumanChannel } from './human-channel.ts'
export { type RunSessionOptions, runSession, type SessionOutcome } from './session.ts'
