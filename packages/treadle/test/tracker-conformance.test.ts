import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LoopConfig } from '../src/config.ts'
import { linearAdapter } from '../src/tracker/linear.ts'
import { markdownAdapter } from '../src/tracker/markdown.ts'
import { TrackerUnavailable } from '../src/tracker/types.ts'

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

const config = (issues: Record<string, unknown>) => ({ issues }) as unknown as LoopConfig

// The Linear adapter caches a project snapshot for 15s; each test advances the
// injected clock so one test's fixture can never answer the next one's query.
let clock = 0
const advanceClock = () => (clock += 60_000)
const linearDeps = (gqlFn: Parameters<typeof linearAdapter>[0]['gqlFn']) => ({
  gqlFn,
  nowFn: advanceClock,
})

const markdownConfig = (dir: string) =>
  config({ tracker: 'markdown', dir, ready: 'ready', working: 'working', parked: 'parked' })

const linearConfig = (dir: string) =>
  config({
    tracker: 'linear',
    dir,
    project: 'P-AUT-130',
    ready: 'Todo',
    working: 'In Progress',
    parked: 'treadle:parked',
    done: 'Done',
  })

async function markdownTracker(files: Record<string, string>): Promise<string> {
  const dir = await makeDir('treadle-conf-md-')
  await mkdir(join(dir, 'issues'), { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, 'issues', name), text)
  }
  return dir
}

type Fixture = {
  id: string
  identifier: string
  title: string
  state: { name: string; type: string }
  labels?: string[]
  blockers?: string[]
}

/**
 * The Linear project shape the adapter reads, with the relations query answered
 * from the fixture. `blockers` are identifiers that block the issue.
 */
function fakeLinear(nodes: Fixture[]) {
  return async (query: string, variables?: Record<string, unknown>): Promise<unknown> => {
    if (query.includes('project(id')) {
      return {
        project: {
          name: 'P-AUT-130',
          teams: {
            nodes: [
              {
                id: 'team-1',
                states: {
                  nodes: [
                    { id: 's-todo', name: 'Todo' },
                    { id: 's-progress', name: 'In Progress' },
                    { id: 's-done', name: 'Done' },
                  ],
                },
                labels: { nodes: [{ id: 'l-parked', name: 'treadle:parked' }] },
              },
            ],
          },
          issues: {
            nodes: nodes.map((node) => ({
              id: node.id,
              identifier: node.identifier,
              title: node.title,
              description: '',
              state: node.state,
              url: `https://linear.app/x/issue/${node.identifier}`,
              labels: { nodes: (node.labels ?? []).map((name) => ({ name })) },
            })),
          },
        },
      }
    }
    if (query.includes('inverseRelations')) {
      const node = nodes.find((candidate) => candidate.id === variables?.id)
      return {
        issue: {
          relations: { nodes: [] },
          inverseRelations: {
            nodes: (node?.blockers ?? []).map((identifier) => ({
              type: 'blocks',
              issue: {
                identifier,
                state: {
                  type: nodes.find((n) => n.identifier === identifier)?.state.type ?? 'started',
                },
              },
            })),
          },
        },
      }
    }
    throw new Error(`unexpected query: ${query.slice(0, 40)}`)
  }
}

const linearNodes = (doneBlocker: boolean): Fixture[] => [
  {
    id: 'u1',
    identifier: 'AUT-1',
    title: '1.1 · leaf',
    state: { name: 'Todo', type: 'unstarted' },
    blockers: ['AUT-2'],
  },
  {
    id: 'u2',
    identifier: 'AUT-2',
    title: '1.0 · base',
    state: {
      name: doneBlocker ? 'Done' : 'In Progress',
      type: doneBlocker ? 'completed' : 'started',
    },
  },
  {
    id: 'u3',
    identifier: 'AUT-3',
    title: '1.2 · other',
    state: { name: 'In Progress', type: 'started' },
  },
  {
    id: 'u4',
    identifier: 'AUT-4',
    title: '1.3 · parked',
    state: { name: 'Todo', type: 'unstarted' },
    labels: ['treadle:parked'],
  },
]

describe('tracker conformance', () => {
  it('markdown: ready excludes an issue with an open blocker, and keeps numeric identity', async () => {
    const dir = await markdownTracker({
      '001-a.md': '---\nstate: ready\ntitle: a\n---\n',
      '002-b.md': '---\nstate: working\ntitle: b\n---\n',
      '003-c.md': '---\nstate: ready\ntitle: c\nblocked_by: [2]\n---\n',
      '004-d.md': '---\ntitle: d\n---\n',
    })
    const adapter = markdownAdapter({ repoDir: dir, config: markdownConfig(dir) })
    const ready = await adapter.listReady()
    expect(ready.map((issue) => issue.displayId)).toEqual(['1'])
    expect(ready[0]?.branch).toBe('loop/1')
    expect(ready[0]?.slug).toBe('001')
    expect(await adapter.state('3')).toBe('ready')
    expect(await adapter.state('4')).toBe(null)
    expect(await adapter.state('99')).toBe('missing')
    const all = await adapter.listAll()
    expect(all.map((issue) => issue.state)).toEqual(['ready', 'working', 'ready', null])
  })

  it('markdown: a transition with an unexpected from is a conflict, not a write', async () => {
    const dir = await markdownTracker({ '001-a.md': '---\nstate: ready\ntitle: a\n---\n' })
    const adapter = markdownAdapter({ repoDir: dir, config: markdownConfig(dir) })
    const lost = await adapter.transition({ to: 'working', from: 'ready' }, '1')
    expect(lost.ok).toBe(true)
    const again = await adapter.transition({ to: 'working', from: 'ready' }, '1')
    expect(again).toMatchObject({ ok: false, reason: 'conflict', current: 'working' })
    const ready = await adapter.transition({ to: 'ready', from: 'working' }, '1')
    expect(ready.ok).toBe(true)
    expect(await adapter.state('1')).toBe('ready')
  })

  it('markdown: a broken tracker is unavailable, not an empty queue', async () => {
    const dir = await makeDir('treadle-conf-broken-')
    const adapter = markdownAdapter({ repoDir: dir, config: markdownConfig(dir) })
    await expect(adapter.listReady()).rejects.toBeInstanceOf(TrackerUnavailable)
  })

  it('linear: ready honours relations, and identity is the frozen identifier', async () => {
    const dir = await makeDir('treadle-conf-linear-')
    const adapter = linearAdapter({
      config: linearConfig(dir),
      ...linearDeps(fakeLinear(linearNodes(false))),
    })
    // AUT-2 is unfinished, so AUT-1 is blocked; nothing else is ready.
    expect(await adapter.listReady()).toEqual([])
    const ready = await adapter.listAll()
    expect(ready.find((issue) => issue.displayId === 'AUT-1')?.branch).toBe('loop/aut-1')
    expect(ready.find((issue) => issue.displayId === 'AUT-1')?.slug).toBe('aut-1')
    expect(ready.find((issue) => issue.displayId === 'AUT-3')?.state).toBe('working')
    expect(ready.find((issue) => issue.displayId === 'AUT-4')?.state).toBe('parked')
    expect(await adapter.state('AUT-99')).toBe('missing')
  })

  it('linear: a done blocker opens the queue, and the issue carries Linear state', async () => {
    const dir = await makeDir('treadle-conf-linear-')
    const adapter = linearAdapter({
      config: linearConfig(dir),
      ...linearDeps(fakeLinear(linearNodes(true))),
    })
    const ready = await adapter.listReady()
    expect(ready.map((issue) => issue.displayId)).toEqual(['AUT-1'])
    expect(await adapter.state('AUT-2')).toBe('done')
  })

  it('linear: transport failure throws instead of reading as drained', async () => {
    const dir = await makeDir('treadle-conf-linear-')
    const adapter = linearAdapter({
      config: linearConfig(dir),
      ...linearDeps(async () => {
        throw new Error('429')
      }),
    })
    await expect(adapter.listReady()).rejects.toBeInstanceOf(TrackerUnavailable)
  })

  it('linear: receipts are journal files, never provider comments', async () => {
    const dir = await makeDir('treadle-conf-journal-')
    const adapter = linearAdapter({
      config: linearConfig(dir),
      ...linearDeps(fakeLinear(linearNodes(true))),
    })
    await adapter.recordPass('AUT-1', '**Receipt — Pass 1**\n')
    const notes = await adapter.notes('AUT-1', 4)
    expect(notes[0]?.body).toContain('Receipt — Pass 1')
  })
})
