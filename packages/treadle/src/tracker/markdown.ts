import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { LoopConfig } from '../config.ts'
import {
  markdownComment,
  markdownIssueUrl,
  markdownListReady,
  markdownListWorking,
  markdownReadLatestNotes,
  markdownReadReceiptHistory,
  markdownRelabel,
  markdownRemoveLabel,
  readIssueFiles,
} from '../loop/markdown-tracker.ts'
import {
  type Issue,
  type State,
  type TrackerAdapter,
  TrackerUnavailable,
  type Transition,
  type TransitionResult,
} from './types.ts'

/**
 * The local markdown tracker: `issues/<n>-<slug>.md` in a git repo the engine
 * pulls before reads and pushes after writes (docs/markdown-issues.md). Its
 * `state:`/`blocked_by:` frontmatter is the reference semantics the other
 * adapters agree with (ADR-0002).
 */
export function markdownAdapter(options: {
  repoDir: string
  config: LoopConfig
  /** Injectable for tests. */
  dirFn?: () => string
}): TrackerAdapter {
  const { repoDir, config } = options
  const dir =
    options.dirFn ??
    (() => {
      const value = config.issues.dir
      if (!value) throw new Error('markdown tracker selected but issues.dir is not set')
      return value
    })
  const labels = config.issues
  const done = 'done'

  const stateOfFile = (file: { state?: string }): State | null => {
    const value = file.state
    if (value === undefined) return null
    if (value === labels.ready) return 'ready'
    if (value === labels.working) return 'working'
    if (value === labels.parked) return 'parked'
    if (value === done) return 'done'
    return 'draft'
  }

  /** Read the files, but let a broken tracker be loud: an outage is not an empty queue. */
  const files = async () => {
    try {
      await readdir(join(dir(), 'issues'))
    } catch (error) {
      throw new TrackerUnavailable('markdown', `cannot read ${join(dir(), 'issues')}`, error)
    }
    return readIssueFiles(dir())
  }

  const state = async (handle: string): Promise<State | null | 'missing'> => {
    const file = (await files()).find((f) => String(f.number) === String(handle))
    return file === undefined ? 'missing' : stateOfFile(file)
  }

  const transition = async (t: Transition, handle: string): Promise<TransitionResult> => {
    const current = await state(handle)
    if (current === 'missing') return { ok: false, reason: 'conflict', current: null }
    if (t.to === 'review') {
      if (current !== null && current !== 'working')
        return { ok: false, reason: 'conflict', current }
    } else if ('from' in t && t.from !== undefined && current !== t.from) {
      return { ok: false, reason: 'conflict', current }
    }
    const number = String(handle)
    if (t.to === 'working') {
      await markdownRelabel(dir(), number, labels.ready, labels.working)
    } else if (t.to === 'ready') {
      await markdownRelabel(dir(), number, labels.working, labels.ready)
    } else if (t.to === 'parked') {
      await markdownRelabel(dir(), number, labels.working, labels.parked)
    } else if (t.to === 'done') {
      await markdownRelabel(dir(), number, '', done)
    } else {
      await markdownRemoveLabel(dir(), number, labels.working)
    }
    return { ok: true }
  }

  /** The queue readers build an Issue without the frozen artifact names. */
  const identity = (issue: Issue): Issue => ({
    ...issue,
    displayId: String(issue.number),
    branch: `loop/${issue.number}`,
    slug: String(issue.number).padStart(3, '0'),
  })

  const issueOf = (file: {
    number: number
    title: string
    body: string
    base?: string | number
    state?: string
  }): Issue & { state: State | null } => ({
    number: file.number,
    displayId: String(file.number),
    branch: `loop/${file.number}`,
    slug: String(file.number).padStart(3, '0'),
    title: file.title,
    body: file.body,
    ...(file.base === undefined ? {} : { base: file.base }),
    state: stateOfFile(file),
  })

  return {
    kind: 'markdown',
    supports: { notes: true, nativeBlockers: false, reviewState: false },

    // The queue read goes through the guard first: a missing/unreadable tracker
    // must throw, not read as drained (markdownListReady would return []).
    listReady: async () => {
      await files()
      return (await markdownListReady(repoDir, dir(), labels.ready)).map(identity)
    },
    listWorking: async () => {
      await files()
      return (await markdownListWorking(dir(), labels.working)).map(identity)
    },
    listAll: async () => (await files()).map(issueOf),

    read: async (handle) => {
      const file = (await files()).find((f) => String(f.number) === String(handle))
      return file === undefined ? null : issueOf(file)
    },

    state,
    transition,

    note: async (handle, body) => {
      await markdownComment(dir(), handle, body)
    },

    issueUrl: async (handle) => markdownIssueUrl(dir(), handle),

    readReceipts: async (handle) => markdownReadReceiptHistory(dir(), handle),
    recordPass: async (handle, body) => markdownComment(dir(), handle, body),
    resetBudget: async (handle) => markdownComment(dir(), handle, '<!-- treadle:budget-reset -->'),
    notes: async (handle, limit) => markdownReadLatestNotes(dir(), handle, limit),
  }
}
