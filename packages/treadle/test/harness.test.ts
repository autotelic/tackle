import { expect, test } from 'vitest'
import { exitCodeOf, treadleHarness } from '../src/Harness.ts'
import type { RunSessionOptions, SessionOutcome } from '../src/session.ts'

const outcome = (terminal: SessionOutcome['terminal']): SessionOutcome => ({
  terminal,
  turns: 1,
  durationMs: 1,
  logPath: '/tmp/log.jsonl',
  lastAssistantText: null,
  costUsd: 0,
  tokens: 0,
})

const options: RunSessionOptions = {
  cwd: '/tmp/repo',
  prompt: 'do the thing',
  maxTurns: 1,
  timeoutMs: 1_000,
  askHumanTimeoutMs: 1_000,
  askHuman: async () => 'ok',
  logPath: '/tmp/log.jsonl',
}

test('the harness runs one turn and returns its outcome', async () => {
  const expected = outcome('completed')
  const harness = treadleHarness({ runSession: async () => expected })
  expect(await harness.run(options)).toBe(expected)
})

test('the kernel exit contract is terminal state, not a new vocabulary', () => {
  expect(exitCodeOf(outcome('completed'))).toBe(0)
  expect(exitCodeOf(outcome('failed'))).toBe(1)
  expect(exitCodeOf(outcome('blocked-on-human'))).toBe(2)
})
