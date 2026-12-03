import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACTIVE_WINDOW_MIN,
  DEAD_MAN_MINUTES,
  decide,
  type LoopFacts,
} from '../src/supervisor/decide.ts'
import { Supervisor } from '../src/supervisor/run.ts'

let dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  dirs = []
})

async function makeDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const now = Date.parse('2026-12-03T12:00:00Z')
const minutesAgo = (minutes: number) => now - minutes * 60_000

const facts = (overrides: Partial<LoopFacts> = {}): LoopFacts => ({
  desired: true,
  running: true,
  lastSessionMs: minutesAgo(1),
  actionable: 2,
  working: 1,
  unfinished: 3,
  pendingQuestionAgeMin: null,
  stuckToolMinutes: null,
  strikes: 0,
  ...overrides,
})

describe('supervisor decide', () => {
  it('not desired means stopped, and a running child is stopped', () => {
    expect(decide(facts({ desired: false, running: false }), { now })).toMatchObject({
      verdict: 'stopped',
      action: 'hold',
    })
    expect(decide(facts({ desired: false, running: true }), { now })).toMatchObject({
      verdict: 'stopped',
      action: 'stop',
    })
  })

  it('a desired loop that is not running is started, and says so', () => {
    const decision = decide(facts({ running: false, lastSessionMs: null }), { now })
    expect(decision).toMatchObject({ verdict: 'down', action: 'start', notify: true })
  })

  it('an unreadable tracker is not an empty board and never triggers a restart', () => {
    const decision = decide(
      facts({ trackerError: 'linear tracker unavailable: HTTP 429', actionable: 0 }),
      { now },
    )
    expect(decision).toMatchObject({ verdict: 'unavailable', action: 'hold', notify: true })
  })

  it('a live pass wins over every stall heuristic', () => {
    const decision = decide(
      facts({ lastSessionMs: now - (ACTIVE_WINDOW_MIN - 1) * 60_000, actionable: 5 }),
      { now },
    )
    expect(decision).toMatchObject({ verdict: 'running', action: 'hold', notify: false })
  })

  it('a question inside its timeout is a wait, not a stall', () => {
    const decision = decide(
      facts({ lastSessionMs: minutesAgo(100), actionable: 0, pendingQuestionAgeMin: 20 }),
      { now },
    )
    expect(decision).toMatchObject({ verdict: 'waiting', action: 'hold' })
  })

  it('dead-man: silent with unfinished work and nothing pending', () => {
    const decision = decide(
      facts({
        lastSessionMs: minutesAgo(DEAD_MAN_MINUTES + 5),
        actionable: 0,
        unfinished: 3,
      }),
      { now },
    )
    expect(decision).toMatchObject({ verdict: 'dead-man', action: 'restart', notify: true })
  })

  it('stalls with work ready, and escalates instead of restarting forever', () => {
    const stalled = decide(facts({ lastSessionMs: minutesAgo(30), actionable: 2 }), { now })
    expect(stalled).toMatchObject({ verdict: 'stalled', action: 'restart' })
    const spent = decide(facts({ lastSessionMs: minutesAgo(30), actionable: 2, strikes: 2 }), {
      now,
      maxStrikes: 2,
    })
    expect(spent).toMatchObject({ verdict: 'stalled', action: 'escalate' })
  })

  it('a hung tool call restarts after the stuck window', () => {
    const decision = decide(facts({ lastSessionMs: minutesAgo(20), stuckToolMinutes: 12 }), { now })
    expect(decision).toMatchObject({ verdict: 'stuck-tool', action: 'restart' })
  })

  it('a drained board runs maintenance, and an empty one is idle', () => {
    expect(
      decide(facts({ lastSessionMs: minutesAgo(10), actionable: 0, unfinished: 0 }), { now }),
    ).toMatchObject({ verdict: 'drained', action: 'maintain' })
    expect(
      decide(facts({ lastSessionMs: minutesAgo(1), actionable: 1, unfinished: 1 }), { now }),
    ).toMatchObject({ verdict: 'running' })
  })
})

describe('supervisor tick', () => {
  async function makeLoop(repoDir: string, trackerDir: string): Promise<void> {
    await mkdir(join(repoDir, '.treadle', 'sessions'), { recursive: true })
    await mkdir(join(trackerDir, 'issues'), { recursive: true })
    await writeFile(join(trackerDir, 'issues', '001-a.md'), '---\nstate: ready\ntitle: a\n---\n')
    await writeFile(
      join(repoDir, 'loop.config.ts'),
      `export default {
  issues: { tracker: 'markdown', dir: ${JSON.stringify(trackerDir)}, ready: 'ready', working: 'working', parked: 'parked' },
  install: 'true',
  checks: [{ name: 'noop', run: 'true', timeoutSeconds: 5 }],
  protectedPaths: [],
  featureDone: { changedPaths: [], requireNewTests: true },
  budgets: { passesPerIssue: 3 },
}
`,
    )
  }

  it('a dry run reports the decision and writes nothing', async () => {
    const repoDir = await makeDir('treadle-sup-repo-')
    const trackerDir = await makeDir('treadle-sup-tracker-')
    const stateDirRoot = await makeDir('treadle-sup-state-')
    await makeLoop(repoDir, trackerDir)
    await writeFile(join(repoDir, '.treadle', 'sessions', 'issue-1-pass-1-x.jsonl'), '{}\n')
    const seen: string[] = []
    const supervisor = new Supervisor({
      config: {
        loops: [{ name: 'demo', repo: repoDir, desired: false }],
        maintainWhenDown: false,
      },
      dryRun: true,
      stateDirRoot,
      notify: async (text) => {
        seen.push(text)
      },
    })
    const decisions = await supervisor.tick()
    expect(decisions[0]?.decision.verdict).toBe('stopped')
    expect(seen).toEqual([])
    // dry run: no journal, no state file
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(stateDirRoot).catch(() => [])).toEqual([])
  })

  it('a loop with a broken config is unavailable, never drained', async () => {
    const repoDir = await makeDir('treadle-sup-broken-')
    const stateDirRoot = await makeDir('treadle-sup-state-')
    const supervisor = new Supervisor({
      config: { loops: [{ name: 'broken', repo: repoDir, desired: true }] },
      dryRun: true,
      stateDirRoot,
    })
    const decisions = await supervisor.tick()
    expect(decisions[0]?.decision.verdict).toBe('unavailable')
    expect(decisions[0]?.decision.action).toBe('hold')
  })
})
