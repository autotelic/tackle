import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LoopConfig } from '../config.ts'
import type { Receipt } from '../receipt.ts'
import { adapterFor } from '../tracker/index.ts'
import type { Issue, State } from '../tracker/types.ts'
import { branchExists, gh, ghJson, git } from './git-exec.ts'

export { BUDGET_RESET_MARKER } from '../receipt.ts'
export {
  type Issue,
  issueBranch,
  issueHandle,
  issueLabel,
  issueSlug,
  type ParkReason,
  type State,
  TrackerUnavailable,
  type Transition,
  type TransitionResult,
} from '../tracker/types.ts'
export { gh, ghJson, git } from './git-exec.ts'
export { hasOpenBlocker, normalizeBase, parseBaseFromBody } from './tracker-parse.ts'

/**
 * The issue-tracker surface (#17, ADR-0002), now over the adapter contract in
 * `tracker/types.ts`. The wrappers below keep the engine's historical function
 * names, so call sites can move to typed transitions a file at a time; new code
 * should call `adapterFor(...).transition(...)` directly.
 */

/** The queue: ready issues with no open blockers, in provider order. */
export async function listReadyIssues(repoDir: string, config: LoopConfig): Promise<Issue[]> {
  return adapterFor(repoDir, config).listReady()
}

export async function listWorkingIssues(repoDir: string, config: LoopConfig): Promise<Issue[]> {
  return adapterFor(repoDir, config).listWorking()
}

/** The label a state means on this tracker (used only by the legacy wrappers). */
function stateLabel(config: LoopConfig, state: State): string | undefined {
  if (state === 'ready') return config.issues.ready
  if (state === 'working') return config.issues.working
  if (state === 'parked') return config.issues.parked
  if (state === 'done') return config.issues.done ?? 'done'
  return undefined
}

/**
 * Legacy: a label pair is what the old seam took. Translate it to the typed
 * transition; an unrecognised pair is a programming error, not a silent no-op.
 */
export async function relabel(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
  _remove: string,
  add: string,
): Promise<void> {
  const adapter = adapterFor(repoDir, config)
  const handle = String(issue)
  if (add === config.issues.working) {
    const result = await adapter.transition({ to: 'working', from: 'ready' }, handle)
    if (!result.ok && result.reason === 'conflict') {
      // The issue was already past `ready` (a re-entry); claim it anyway.
      await adapter.transition({ to: 'working' }, handle)
    }
    return
  }
  if (add === config.issues.ready) return void (await adapter.transition({ to: 'ready' }, handle))
  if (add === config.issues.parked)
    return void (await adapter.transition({ to: 'parked', reason: 'no-rule' }, handle))
  // 'done' is the canonical state name; a provider may call it 'Done'.
  if (add === (config.issues.done ?? 'done') || add === 'done')
    return void (await adapter.transition({ to: 'done', evidence: 'merge' }, handle))
  throw new Error(`relabel: no transition for state "${add}"`)
}

export async function removeLabel(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
  _label: string,
): Promise<void> {
  await adapterFor(repoDir, config).transition({ to: 'review' }, String(issue))
}

export async function comment(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
  body: string,
): Promise<void> {
  await adapterFor(repoDir, config).note(String(issue), body)
}

export async function issueUrl(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
): Promise<string | null> {
  return adapterFor(repoDir, config).issueUrl(String(issue))
}

export async function readLabels(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
): Promise<string[]> {
  const state = await adapterFor(repoDir, config).state(String(issue))
  if (state === null || state === 'missing') return []
  const label = stateLabel(config, state)
  return label === undefined ? [] : [label]
}

/** Receipts from the issue's journal (#8). */
export async function readReceiptHistory(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
): Promise<Receipt[]> {
  return adapterFor(repoDir, config).readReceipts(String(issue))
}

/**
 * The newest prose notes in the issue's journal (markdown/linear — GitHub
 * comments are their own surface). Optional prompt context; empty is normal.
 */
export async function readLatestNotes(
  repoDir: string,
  config: LoopConfig,
  issue: string | number,
  limit = 4,
): Promise<{ at: string; body: string }[]> {
  return adapterFor(repoDir, config).notes(String(issue), limit)
}

// ── Base resolution (#17, stacked PRs) ──────────────────────────────────

export type BaseRef = {
  /** Ref to branch the worktree from and diff against (e.g. origin/develop, loop/3). */
  ref: string
  /** Branch name for `gh pr create --base` (e.g. develop, loop/3). */
  name: string
}

/**
 * What the issue's branch starts from: an explicit `base` (a number or
 * numeric string → that issue's loop/<n> branch; anything else → the ref as
 * given); otherwise the integration branch when one is configured
 * (ADR-0003's feature-branch shift); otherwise the repo's own default branch
 * (origin/HEAD, falling back to origin/main, then main).
 */
export async function resolveBaseRef(
  repoDir: string,
  issue: Issue,
  integrationBranch?: string,
): Promise<BaseRef> {
  if (issue.base !== undefined) {
    const issueNumber =
      typeof issue.base === 'number'
        ? issue.base
        : /^\d+$/.test(issue.base.trim())
          ? Number.parseInt(issue.base.trim(), 10)
          : undefined
    if (issueNumber !== undefined) {
      // The ref must actually exist: a stacked issue resumed after its
      // parent merged (and maintenance deleted the parent branch) must not
      // diff or branch against a dead ref. Fall through to the integration
      // or default branch when it's gone.
      if (await branchExists(repoDir, `loop/${issueNumber}`))
        return { ref: `loop/${issueNumber}`, name: `loop/${issueNumber}` }
    } else {
      const base = String(issue.base)
      return { ref: base, name: base.replace(/^origin\//, '') }
    }
  }
  if (integrationBranch) return { ref: `origin/${integrationBranch}`, name: integrationBranch }
  const head = await git(
    repoDir,
    'symbolic-ref',
    '--quiet',
    '--short',
    'refs/remotes/origin/HEAD',
  ).then(
    (value) => value,
    () => '',
  )
  if (head) return { ref: head, name: head.replace(/^origin\//, '') }
  // origin/HEAD unset (a fresh or fetch-only clone): ask the remote itself.
  const lsRemote = await git(repoDir, 'ls-remote', '--symref', 'origin', 'HEAD').then(
    (value) => value,
    () => '',
  )
  const remoteBranch = lsRemote.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/m)?.[1]
  if (remoteBranch) return { ref: `origin/${remoteBranch}`, name: remoteBranch }
  const hasMain = await git(repoDir, 'rev-parse', '--verify', 'origin/main').then(
    () => true,
    () => false,
  )
  return hasMain ? { ref: 'origin/main', name: 'main' } : { ref: 'main', name: 'main' }
}

// ── The work-present guard (#9's Feature done) ──────────────────────────

/**
 * Work present (#9's Feature done guard): the branch changes code in
 * featureDone.changedPaths and (when requireNewTests) the unit test report
 * counts more tests than the base branch's.
 *
 * The baseline count comes from `baseCount` when the caller has one — the
 * count captured on the fresh branch at creation — and otherwise from the
 * repo's own unit report. The fallback exists for pre-baseline branches;
 * the repo-level snapshot goes stale (it outlives the worktree that wrote
 * it and can carry unmerged branches' tests), so callers should prefer
 * capturing a per-issue baseline at branch creation.
 */
export async function workPresent(options: {
  repoDir: string
  worktreeDir: string
  baseRef: string
  changedPaths: string[]
  requireNewTests: boolean
  unitReportPath: string
  baseCount?: number | null
}): Promise<{ present: boolean; detail: string }> {
  const diff = await git(
    options.worktreeDir,
    'diff',
    '--name-only',
    `${options.baseRef}...HEAD`,
    '--',
    ...options.changedPaths,
  )
  if (diff.length === 0) {
    return { present: false, detail: `no changes in ${options.changedPaths.join(', ')}` }
  }
  if (!options.requireNewTests) return { present: true, detail: 'code changes present' }

  const current = await countTests(join(options.worktreeDir, options.unitReportPath))
  const base =
    options.baseCount !== undefined && options.baseCount !== null
      ? options.baseCount
      : await countTests(join(options.repoDir, options.unitReportPath))
  if (current === null) return { present: false, detail: 'no unit test report on the branch' }
  if (base !== null && current <= base) {
    return { present: false, detail: `test count did not grow (${base} → ${current})` }
  }
  return { present: true, detail: `code changes + tests grew (${base ?? '?'} → ${current})` }
}

async function countTests(reportPath: string): Promise<number | null> {
  try {
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as { numTotalTests?: number }
    return typeof report.numTotalTests === 'number' ? report.numTotalTests : null
  } catch {
    return null
  }
}
