import type { LoopConfig } from '../config.ts'
import { branchExists, gh, ghJson } from '../loop/git-exec.ts'
import {
  type Issue,
  issueHandle,
  type State,
  type TrackerAdapter,
  TrackerUnavailable,
  type Transition,
  type TransitionResult,
} from './types.ts'

/**
 * GitHub issues via the `gh` CLI (the original tracker, ADR-0001). Labels are
 * the queue state; `blockedBy` is GitHub's native blocking edge; a stacked base
 * is a `Base: <ref>` body line (#17).
 */

function withParsedBase(issue: Issue): Issue {
  const value = issue.body.match(/^base:\s*(\S+)\s*$/im)?.[1]
  if (value === undefined) return issue
  const base = /^\d+$/.test(value) ? Number.parseInt(value, 10) : value
  return { ...issue, base }
}

/** An issue is blocked while any issue that blocks it is still open. */
function hasOpenBlocker(issue: Issue): boolean {
  const blockedBy = issue.blockedBy
  if (!blockedBy) return false
  if (blockedBy.nodes.length > 0) return blockedBy.nodes.some((node) => node.state === 'OPEN')
  return blockedBy.totalCount > 0
}

async function closedNumbers(repoDir: string): Promise<Set<number>> {
  return new Set(
    (
      await ghJson<{ number: number }[]>(
        repoDir,
        'issue',
        'list',
        '--state',
        'closed',
        '--json',
        'number',
        '--limit',
        '100',
      )
    ).map((issue) => issue.number),
  )
}

/** A numeric base whose issue is closed (merged) branches from the default branch. */
function normalizeBase(issue: Issue, closed: Set<number>): Issue {
  if (typeof issue.base === 'number' && closed.has(issue.base)) {
    const { base: _base, ...rest } = issue
    return rest
  }
  return issue
}

export function githubAdapter(options: {
  repoDir: string
  config: LoopConfig
  /** Injectable for tests: same surface as ghJson. */
  ghJsonFn?: typeof ghJson
}): TrackerAdapter {
  const { repoDir, config } = options
  const ghJsonFn = options.ghJsonFn ?? ghJson
  const labels = config.issues
  const doneState = 'done'

  const readAllOpen = async (): Promise<(Issue & { labels?: { name: string }[] })[]> => {
    try {
      return await ghJsonFn<(Issue & { labels?: { name: string }[] })[]>(
        repoDir,
        'issue',
        'list',
        '--state',
        'open',
        '--json',
        'number,title,body,blockedBy,labels',
        '--limit',
        '100',
      )
    } catch (error) {
      throw new TrackerUnavailable('github', 'issue list failed', error)
    }
  }

  const listReady = async (): Promise<Issue[]> => {
    let listed: Issue[]
    try {
      listed = await ghJsonFn<Issue[]>(
        repoDir,
        'issue',
        'list',
        '--state',
        'open',
        '--label',
        labels.ready,
        '--json',
        'number,title,body,blockedBy',
        '--limit',
        '50',
      )
    } catch (error) {
      throw new TrackerUnavailable('github', 'ready queue read failed', error)
    }
    const withBases = listed.map(withParsedBase)
    const closed = withBases.some((issue) => typeof issue.base === 'number')
      ? await closedNumbers(repoDir)
      : new Set<number>()
    const ready: Issue[] = []
    for (const candidate of withBases.map((issue) => normalizeBase(issue, closed))) {
      if (hasOpenBlocker(candidate)) continue
      // Stacking gate (#17): a numeric base branches from that issue's
      // loop/<n> branch, so the issue cannot start until the base has.
      if (
        typeof candidate.base === 'number' &&
        !(await branchExists(repoDir, `loop/${candidate.base}`))
      )
        continue
      ready.push(candidate)
    }
    return ready.sort((a, b) => a.number - b.number)
  }

  const listWorking = async (): Promise<Issue[]> => {
    let listed: Issue[]
    try {
      listed = await ghJsonFn<Issue[]>(
        repoDir,
        'issue',
        'list',
        '--state',
        'open',
        '--label',
        labels.working,
        '--json',
        'number,title,body',
        '--limit',
        '50',
      )
    } catch (error) {
      throw new TrackerUnavailable('github', 'working queue read failed', error)
    }
    const withBases = listed.map(withParsedBase)
    const closed = withBases.some((issue) => typeof issue.base === 'number')
      ? await closedNumbers(repoDir)
      : new Set<number>()
    return withBases.map((issue) => normalizeBase(issue, closed))
  }

  const treadleLabels = (): Set<string> =>
    new Set([labels.ready, labels.working, labels.parked, doneState])

  const stateOf = async (handle: string): Promise<State | null | 'missing'> => {
    const found = await ghJsonFn<{ labels: { name: string }[] }>(
      repoDir,
      'issue',
      'view',
      handle,
      '--json',
      'labels',
    ).catch((error: unknown) => {
      throw new TrackerUnavailable('github', `issue ${handle} read failed`, error)
    })
    const name = found.labels.find((label) => treadleLabels().has(label.name))?.name
    if (name === undefined) return null
    if (name === doneState) return 'done'
    if (name === labels.ready) return 'ready'
    if (name === labels.working) return 'working'
    return 'parked'
  }

  const transition = async (t: Transition, handle: string): Promise<TransitionResult> => {
    const current = await stateOf(handle)
    if (current === 'missing') return { ok: false, reason: 'conflict', current: null }
    if (t.to === 'review') {
      if (current !== null && current !== 'working')
        return { ok: false, reason: 'conflict', current }
    } else if ('from' in t && t.from !== undefined && current !== t.from) {
      return { ok: false, reason: 'conflict', current }
    }
    const target =
      t.to === 'working'
        ? labels.working
        : t.to === 'ready'
          ? labels.ready
          : t.to === 'parked'
            ? labels.parked
            : t.to === 'done'
              ? doneState
              : null
    const remove: string[] =
      current === null ? [] : [current === 'done' ? doneState : labelOf(current)]
    if (target === null) {
      // review: clear the queue label; an open PR is the done marker.
      for (const label of remove) {
        await gh(repoDir, 'issue', 'edit', handle, '--remove-label', label)
      }
      return { ok: true }
    }
    const args = ['issue', 'edit', handle]
    for (const label of remove) if (label !== target) args.push('--remove-label', label)
    args.push('--add-label', target)
    await gh(repoDir, ...args)
    return { ok: true }
  }

  const labelOf = (state: State): string =>
    state === 'ready'
      ? labels.ready
      : state === 'working'
        ? labels.working
        : state === 'parked'
          ? labels.parked
          : doneState

  const issueOf = (raw: Issue & { state?: string }): Issue & { state: State | null } => ({
    ...raw,
    displayId: String(raw.number),
    branch: `loop/${raw.number}`,
    slug: String(raw.number),
    state:
      raw.state === labels.ready
        ? 'ready'
        : raw.state === labels.working
          ? 'working'
          : raw.state === labels.parked
            ? 'parked'
            : raw.state === doneState
              ? 'done'
              : null,
  })

  return {
    kind: 'github',
    supports: { notes: false, nativeBlockers: true, reviewState: false },

    listReady: async () => (await listReady()).map(issueOf),
    listWorking: async () => (await listWorking()).map(issueOf),
    listAll: async () => {
      // One call: labels carry the state, the body carries the stacked base.
      // A per-issue `issue view` here was N+1 calls a maintenance pass would pay.
      return (await readAllOpen()).map((raw) => {
        const state = (raw.labels ?? []).find((label) => treadleLabels().has(label.name))?.name
        return issueOf({ ...withParsedBase(raw), state })
      })
    },

    read: async (handle) => {
      const raw = await ghJsonFn<Issue & { state?: string }>(
        repoDir,
        'issue',
        'view',
        handle,
        '--json',
        'number,title,body,blockedBy',
      )
      return issueOf(raw)
    },

    state: stateOf,

    transition,

    note: async (handle, body) => {
      await gh(repoDir, 'issue', 'comment', handle, '--body', body)
    },

    issueUrl: async (handle) => {
      const nwo = await gh(
        repoDir,
        'repo',
        'view',
        '--json',
        'nameWithOwner',
        '--jq',
        '.nameWithOwner',
      ).then(
        (s) => s.trim(),
        () => null,
      )
      return nwo ? `https://github.com/${nwo}/issues/${handle}` : null
    },

    readReceipts: async (handle) => {
      const result = await ghJsonFn<{ comments: { body: string }[] }>(
        repoDir,
        'issue',
        'view',
        handle,
        '--json',
        'comments',
      )
      const { parseReceipt, BUDGET_RESET_MARKER } = await import('../receipt.ts')
      let resetAt = -1
      for (const [i, { body }] of result.comments.entries()) {
        if (body.includes(BUDGET_RESET_MARKER)) resetAt = i
      }
      const receipts = []
      for (const { body } of result.comments.slice(resetAt + 1)) {
        const receipt = parseReceipt(body)
        if (receipt) receipts.push(receipt)
      }
      return receipts.sort((a, b) => a.pass - b.pass)
    },

    recordPass: async (handle, body) => {
      await gh(repoDir, 'issue', 'comment', handle, '--body', body)
    },

    resetBudget: async (handle) => {
      const { BUDGET_RESET_MARKER } = await import('../receipt.ts')
      await gh(repoDir, 'issue', 'comment', handle, '--body', BUDGET_RESET_MARKER)
    },

    notes: async () => [],
  }
}

export { issueHandle }
