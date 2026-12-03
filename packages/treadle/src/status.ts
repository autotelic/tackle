#!/usr/bin/env node
/**
 * Read-only status for one loop: what the tracker holds, what the loop is doing,
 * what tonight has cost, and which open PRs are red. No writes, no labels, no
 * git fetch — the point is that asking "status?" cannot regress the loop.
 *
 * Usage:
 *   node src/status.ts [--repo <loop target>] [--config <loop.config.ts>] [--json]
 *
 * Defaults: --repo is the cwd, --config is <repo>/loop.config.ts.
 *
 * The three questions it answers, from the collab loop's 2026-11-30 post-mortem:
 * how many tickets are done, which open PRs are red *by check name*, and
 * whether the loop wrote anything recently. Every "status?" that turned into a
 * repair that day cost a regression; this exists so it does not have to.
 */
import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { type LoopConfig, loadConfig } from './config.ts'
import { adapterFor } from './tracker/index.ts'
import { issueBranch, issueHandle, TrackerUnavailable } from './tracker/types.ts'

const sh = promisify(execFile)

export type OpenPr = {
  number: number
  branch: string
  title: string
  draft: boolean
  /** Failing check names (job names, not matrix shards). Empty = not red. */
  failing: string[]
}

export type StatusFacts = {
  repoDir: string
  configPath: string
  tracker: { kind: 'markdown' | 'github' | 'linear'; dir?: string }
  loop: { pid: number | null; alive: boolean; lockPath: string }
  lastSessionMs: number | null
  tickets: Record<string, number>
  nightly: { date: string; passes: number; costUsd: number } | null
  today: string
  prs: OpenPr[] | null
  prsError?: string
  /** The queue could not be read (an outage is not an empty board). */
  trackerError?: string
}

/** gh is not always on a non-interactive ssh PATH (the watchdogs learnt this too). */
async function ghBinary(): Promise<string> {
  for (const candidate of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try {
      await sh(candidate, ['--version'])
      return candidate
    } catch {
      // try the next home
    }
  }
  throw new Error('gh not found')
}

export async function repoSlug(repoDir: string): Promise<string> {
  const gh = await ghBinary()
  const { stdout } = await sh(
    gh,
    ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
    {
      cwd: repoDir,
    },
  )
  return stdout.trim()
}

/**
 * The loop's own open PRs: its issue branches (`loop/<issue number>`) and its
 * integration/review branch. Two loops can target clones of the SAME repo, so a
 * bare `loop/*` filter would show one loop's work in the other's status.
 */
export type PrFilter = {
  integrationBranch?: string
  /** Issue handles (display ids), compared case-insensitively. */
  issues: Set<string>
}

export function belongsToLoop(headRefName: string, filter: PrFilter): boolean {
  if (filter.integrationBranch !== undefined && headRefName === filter.integrationBranch)
    return true
  const match = headRefName.match(/^loop\/(.+)$/)
  return match?.[1] !== undefined && filter.issues.has(match[1].toLowerCase())
}

export async function openPrs(repoDir: string, filter: PrFilter): Promise<OpenPr[]> {
  const gh = await ghBinary()
  const slug = await repoSlug(repoDir)
  const { stdout } = await sh(
    gh,
    [
      'pr',
      'list',
      '--repo',
      slug,
      '--state',
      'open',
      '--limit',
      '100',
      '--json',
      'number,headRefName,title,isDraft,statusCheckRollup',
    ],
    { cwd: repoDir },
  )
  const rows = JSON.parse(stdout) as {
    number: number
    headRefName: string
    title: string
    isDraft: boolean
    statusCheckRollup?: { name?: string; conclusion?: string }[]
  }[]
  return rows
    .filter((pr) => belongsToLoop(pr.headRefName, filter))
    .map((pr) => ({
      number: pr.number,
      branch: pr.headRefName,
      title: pr.title,
      draft: pr.isDraft,
      failing: [
        ...new Set(
          (pr.statusCheckRollup ?? [])
            .filter((check) => check.conclusion === 'FAILURE')
            .map((check) => (check.name ?? '').split(' / ')[0] as string)
            .filter(Boolean),
        ),
      ],
    }))
    .sort((a, b) => a.number - b.number)
}

function todayKey(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** The Loop's lock file, and whether its pid is still a live process. */
export async function lockInfo(
  repoDir: string,
  /** Overridden by tests; the loop always uses the home directory. */
  stateDirRoot: string = homedir(),
): Promise<{ pid: number | null; alive: boolean; lockPath: string }> {
  const lockPath = join(stateDirRoot, '.treadle', repoDir.replaceAll('/', '-'), 'lock')
  try {
    const pid = Number.parseInt((await readFile(lockPath, 'utf8')).trim(), 10)
    if (!Number.isFinite(pid)) return { pid: null, alive: false, lockPath }
    try {
      process.kill(pid, 0)
      return { pid, alive: true, lockPath }
    } catch {
      return { pid, alive: false, lockPath }
    }
  } catch {
    return { pid: null, alive: false, lockPath }
  }
}

export async function lastSessionMs(treadleDir: string): Promise<number | null> {
  try {
    const names = (await readdir(join(treadleDir, 'sessions'))).filter((n) => n.endsWith('.jsonl'))
    let newest: number | null = null
    for (const name of names) {
      const { mtimeMs } = await stat(join(treadleDir, 'sessions', name))
      if (newest === null || mtimeMs > newest) newest = mtimeMs
    }
    return newest
  } catch {
    return null
  }
}

async function nightlyState(
  repoDir: string,
  config: LoopConfig,
): Promise<{ date: string; passes: number; costUsd: number } | null> {
  const path =
    config.issues.tracker === 'markdown'
      ? join(config.issues.dir as string, '.treadle-nightly.json')
      : join(repoDir, '.treadle', 'nightly.json')
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as {
      date?: string
      passes?: number
      costUsd?: number
    }
    if (typeof parsed.date !== 'string') return null
    return { date: parsed.date, passes: parsed.passes ?? 0, costUsd: parsed.costUsd ?? 0 }
  } catch {
    return null
  }
}

export async function gatherStatus(options: {
  repoDir: string
  configPath?: string
  /** Tests pass a loaded config so no temp loop.config.ts is needed. */
  config?: LoopConfig
  now?: Date
  /** Root the lock lookup under (tests); the loop's own is the home directory. */
  stateDirRoot?: string
  /** Injectable for tests: no network, no gh. */
  prsFn?: (repoDir: string, filter: PrFilter) => Promise<OpenPr[]>
}): Promise<StatusFacts> {
  const repoDir = resolve(options.repoDir)
  const configPath = options.configPath ?? join(repoDir, 'loop.config.ts')
  const config = options.config ?? (await loadConfig(configPath))
  const now = options.now ?? new Date()
  const treadleDir = join(repoDir, '.treadle')

  const tickets: Record<string, number> = {}
  const issueNumbers = new Set<string>()
  let trackerError: string | undefined
  const all = await adapterFor(repoDir, config)
    .listAll()
    .catch((error: unknown) => {
      if (error instanceof TrackerUnavailable) {
        trackerError = error.message
        return []
      }
      throw error
    })
  for (const issue of all) {
    issueNumbers.add(issueHandle(issue).toLowerCase())
    const state = issue.state ?? 'draft'
    tickets[state] = (tickets[state] ?? 0) + 1
  }

  let prs: OpenPr[] | null = null
  let prsError: string | undefined
  const filter: PrFilter = {
    ...(config.integrationBranch === undefined
      ? {}
      : { integrationBranch: config.integrationBranch }),
    issues: issueNumbers,
  }
  try {
    prs = await (options.prsFn ?? openPrs)(repoDir, filter)
  } catch (error) {
    prsError = error instanceof Error ? error.message : String(error)
  }

  return {
    repoDir,
    configPath,
    tracker:
      config.issues.tracker === 'markdown' || config.issues.tracker === 'linear'
        ? {
            kind: config.issues.tracker,
            ...(config.issues.dir === undefined ? {} : { dir: config.issues.dir }),
          }
        : { kind: 'github' },
    loop: await lockInfo(repoDir, options.stateDirRoot),
    lastSessionMs: await lastSessionMs(treadleDir),
    tickets,
    nightly: await nightlyState(repoDir, config),
    today: todayKey(now),
    prs,
    ...(prsError === undefined ? {} : { prsError }),
    ...(trackerError === undefined ? {} : { trackerError }),
  }
}

function ageLabel(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes} min ago`
  if (minutes < 48 * 60) return `${(minutes / 60).toFixed(1)} h ago`
  return `${Math.round(minutes / 1440)} d ago`
}

/** Pure: the same facts always render the same text. */
export function renderStatus(facts: StatusFacts, now: Date = new Date()): string {
  const lines: string[] = []
  lines.push(`treadle status — ${facts.repoDir}`)
  lines.push(
    `config    ${facts.configPath}` +
      (facts.tracker.kind === 'markdown' || facts.tracker.kind === 'linear'
        ? ` (${facts.tracker.kind}: ${facts.tracker.dir ?? 'journal'})`
        : ' (github)'),
  )
  lines.push(
    `loop      ${
      facts.loop.alive
        ? `running (pid ${facts.loop.pid})`
        : facts.loop.pid === null
          ? 'not running (no lock)'
          : `not running (stale lock pid ${facts.loop.pid})`
    }`,
  )
  lines.push(
    `session   ${
      facts.lastSessionMs === null
        ? 'no session logs'
        : `${ageLabel(now.getTime() - facts.lastSessionMs)} (${new Date(
            facts.lastSessionMs,
          ).toISOString()})`
    }`,
  )
  const order = ['done', 'ready', 'working', 'parked', 'draft']
  const states = [
    ...order.filter((state) => state in facts.tickets),
    ...Object.keys(facts.tickets)
      .filter((state) => !order.includes(state))
      .sort(),
  ]
  if (facts.trackerError !== undefined) {
    lines.push(`queue     unavailable — ${facts.trackerError}`)
  }
  lines.push(
    `tickets   ${
      states.length === 0
        ? 'none'
        : states.map((state) => `${state} ${facts.tickets[state]}`).join(' · ')
    }`,
  )
  lines.push(
    `nightly   ${
      facts.nightly === null
        ? 'no record'
        : facts.nightly.date === facts.today
          ? `${facts.nightly.passes} passes · $${facts.nightly.costUsd.toFixed(2)} today`
          : `0 passes today (last ${facts.nightly.date}: ${facts.nightly.passes} passes · $${facts.nightly.costUsd.toFixed(2)})`
    }`,
  )
  if (facts.prs === null) {
    lines.push(`prs       unknown — ${facts.prsError ?? 'gh unavailable'}`)
  } else if (facts.prs.length === 0) {
    lines.push('prs       none open')
  } else {
    lines.push(`prs       ${facts.prs.length} open`)
    for (const pr of facts.prs) {
      const red = pr.failing.length > 0 ? `RED: ${pr.failing.join(', ')}` : 'pending'
      lines.push(`  #${pr.number} ${pr.branch}${pr.draft ? ' (draft)' : ''}  ${red}  ${pr.title}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function parseArgs(argv: string[]): {
  repo: string
  config?: string
  json: boolean
  ready: boolean
} {
  const args: Record<string, string> = {}
  let json = false
  let ready = false
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key === '--json') {
      json = true
      continue
    }
    if (key === '--ready') {
      ready = true
      continue
    }
    const value = argv[i + 1]
    if (key === undefined || !key.startsWith('--') || value === undefined) {
      console.error('usage: node src/status.ts [--repo <loop target>] [--config <file>] [--json]')
      process.exit(64)
    }
    args[key.slice(2)] = value
    i += 1
  }
  return {
    repo: resolve(args.repo ?? process.cwd()),
    json,
    ready,
    ...(args.config === undefined ? {} : { config: resolve(args.config) }),
  }
}

if (process.argv[1]?.endsWith('status.ts') || process.argv[1]?.endsWith('status.js')) {
  const args = parseArgs(process.argv.slice(2))
  const configPath = args.config ?? join(args.repo, 'loop.config.ts')
  if (args.ready) {
    // The dry run: what the queue would offer right now, with the blockers that
    // hold each one back. Nothing is written, no pass is spent.
    const config = await loadConfig(configPath)
    const adapter = adapterFor(args.repo, config)
    try {
      const ready = await adapter.listReady()
      if (args.json) {
        process.stdout.write(
          `${JSON.stringify(
            ready.map((issue) => ({
              id: issueHandle(issue),
              title: issue.title,
              branch: issueBranch(issue),
              blockers: issue.blockedBy?.totalCount ?? 0,
            })),
            null,
            1,
          )}\n`,
        )
      } else {
        const all = await adapter.listAll()
        const inDoor = all.filter((issue) => issue.state === 'ready').length
        const project = config.issues.project
        process.stdout.write(
          `ready (${config.issues.tracker ?? 'github'}${project === undefined ? '' : ` ${project}`}) — ${ready.length}\n`,
        )
        for (const issue of ready) {
          process.stdout.write(
            `  ${issueHandle(issue)}  ${issueBranch(issue)}  blockers ${issue.blockedBy?.totalCount ?? 0}  ${issue.title}\n`,
          )
        }
        // Why the number is what it is: a ticket in the ready state whose
        // blockers are open is held, not missing; everything else has not been
        // moved to the door yet.
        process.stdout.write(
          `  held in "${config.issues.ready}" by blockers: ${Math.max(0, inDoor - ready.length)}\n` +
            `  not yet in "${config.issues.ready}": ${all.length - inDoor}\n`,
        )
      }
    } catch (error) {
      if (!(error instanceof TrackerUnavailable)) throw error
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 1
    }
  } else {
    const facts = await gatherStatus({
      repoDir: args.repo,
      ...(args.config === undefined ? {} : { configPath: args.config }),
    })
    process.stdout.write(args.json ? `${JSON.stringify(facts, null, 1)}\n` : renderStatus(facts))
  }
}
