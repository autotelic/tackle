/**
 * The harness seam, as the factory consumes it.
 *
 * The loop, budgets and receipts belong to the kernel; treadle runs one session turn and stops at
 * a terminal state. Exporting the seam as a package is what lets the kernel call it in-process
 * instead of spawning `run-session.ts`.
 */
export { treadleHarness, exitCodeOf, type Harness } from "./Harness.ts"
export { runSession, type RunSessionOptions, type SessionOutcome } from "./session.ts"
export { createHumanChannel, type HumanChannel } from "./human-channel.ts"
