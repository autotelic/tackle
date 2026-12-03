import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LoopConfig } from '../src/config.ts'
import { belongsToLoop, gatherStatus, renderStatus, type StatusFacts } from '../src/status.ts'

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

const markdownConfig = (trackerDir: string) =>
  ({
    issues: {
      tracker: 'markdown',
      dir: trackerDir,
      ready: 'ready',
      working: 'working',
      parked: 'parked',
    },
  }) as unknown as LoopConfig

/** A tracker with one done, one ready and one parked ticket. */
async function makeTracker(): Promise<string> {
  const dir = await makeDir('treadle-status-tracker-')
  await mkdir(join(dir, 'issues'), { recursive: true })
  await writeFile(join(dir, 'issues', '001-a.md'), '---\nstate: done\ntitle: a\n---\n# a\n')
  await writeFile(join(dir, 'issues', '002-b.md'), '---\nstate: ready\ntitle: b\n---\n# b\n')
  await writeFile(join(dir, 'issues', '003-c.md'), '---\nstate: parked\ntitle: c\n---\n# c\n')
  return dir
}

const facts = (overrides: Partial<StatusFacts> = {}): StatusFacts => ({
  repoDir: '/repo',
  configPath: '/repo/loop.config.ts',
  tracker: { kind: 'markdown', dir: '/tracker' },
  loop: { pid: 42, alive: true, lockPath: '/lock' },
  lastSessionMs: null,
  tickets: { done: 33, ready: 0, working: 0, parked: 0 },
  nightly: null,
  today: '2026-12-02',
  prs: [],
  ...overrides,
})

describe('status', () => {
  it('counts every ticket state from the tracker', async () => {
    const trackerDir = await makeTracker()
    const repoDir = await makeDir('treadle-status-repo-')
    const result = await gatherStatus({
      repoDir,
      config: markdownConfig(trackerDir),
      configPath: '/tracker/loop.config.ts',
      prsFn: async () => [],
      stateDirRoot: repoDir,
    })
    expect(result.tickets).toEqual({ done: 1, ready: 1, parked: 1 })
    expect(result.prs).toEqual([])
  })

  it('names the failing checks on an open red PR, and says pending otherwise', () => {
    const text = renderStatus(
      facts({
        prs: [
          {
            number: 1934,
            branch: 'loop/16',
            title: '2.5 · empty states',
            draft: true,
            failing: ['test-permissions'],
          },
          {
            number: 1930,
            branch: 'loop/11',
            title: '1.4 · persona proof',
            draft: false,
            failing: [],
          },
        ],
      }),
      new Date('2026-12-02T12:00:00Z'),
    )
    expect(text).toContain('#1934 loop/16 (draft)  RED: test-permissions')
    expect(text).toContain('#1930 loop/11  pending')
    expect(text).toContain('prs       2 open')
  })

  it('a stale lock is not running; a stale nightly file is not today', async () => {
    const dir = await makeDir('treadle-status-state-')
    const repoDir = '/Users/someone/loop'
    const lockDir = join(dir, '.treadle', repoDir.replaceAll('/', '-'))
    await mkdir(lockDir, { recursive: true })
    // PID 1 is alive and not ours; a pid that cannot exist is the stale case.
    await writeFile(join(lockDir, 'lock'), '999999\n')
    const lock = await (await import('../src/status.ts')).lockInfo(repoDir, dir)
    expect(lock.alive).toBe(false)
    expect(lock.pid).toBe(999999)

    const text = renderStatus(
      facts({
        loop: { pid: null, alive: false, lockPath: '/lock' },
        nightly: { date: '2026-12-01', passes: 46, costUsd: 2.11 },
      }),
    )
    expect(text).toContain('not running (no lock)')
    expect(text).toContain('0 passes today (last 2026-12-01: 46 passes · $2.11)')
  })

  it('a loop only claims its own PRs when two loops share one repo', () => {
    const filter = { integrationBranch: 'loop/collab-integration', issues: new Set(['34', '16']) }
    expect(belongsToLoop('loop/34', filter)).toBe(true)
    expect(belongsToLoop('loop/collab-integration', filter)).toBe(true)
    // Another loop's ticket branch, its review branch, and a hand branch.
    expect(belongsToLoop('loop/11', filter)).toBe(false)
    expect(belongsToLoop('loop/calendar-integration', filter)).toBe(false)
    expect(belongsToLoop('hand/thing', filter)).toBe(false)
  })

  it("a Linear branch is this loop's when its handle is in scope", () => {
    const filter = {
      integrationBranch: 'loop/notifications-integration',
      issues: new Set(['aut-462']),
    }
    expect(belongsToLoop('loop/aut-462', filter)).toBe(true)
    expect(belongsToLoop('loop/notifications-integration', filter)).toBe(true)
    expect(belongsToLoop('loop/aut-463', filter)).toBe(false)
  })

  it('says gh is unavailable instead of failing the whole report', () => {
    const text = renderStatus(facts({ prs: null, prsError: 'gh not found' }))
    expect(text).toContain('prs       unknown — gh not found')
    expect(text).toContain('tickets   done 33')
  })
})
