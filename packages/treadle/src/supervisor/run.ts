/**
 * The supervisor's runner: one tick reads every loop's facts, decides, acts.
 *
 * The loops are children of this process (the factory's model: one supervisor
 * per machine, workers are children) rather than one launchd job each. That is
 * not a preference for daemons — it is what makes "is it supposed to be running"
 * a state: `desired` is in the config, the sweep starts a desired loop with no
 * live child, a clean exit is respected (the loop stopped itself: cap, circuit
 * breaker, Stop), and a second process cannot start a second copy because the
 * child holds the loop's own lock.
 *
 * Kept free of scheduling policy: the only actions are start / stop / restart /
 * maintain, and every one of them is a decision in `decide.ts`.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../config.ts'
import { maintenance } from '../maintenance.ts'
import { stateDir } from '../state-dir.ts'
import { lastSessionMs, lockInfo } from '../status.ts'
import { loadTelePiConfig, sendTelegramMessage, telePiConfigExists } from '../telepi.ts'
import { adapterFor } from '../tracker/index.ts'
import {
  DEFAULT_STRIKES,
  DEFAULT_TICK_SECONDS,
  type Decision,
  decide,
  type LoopFacts,
  type LoopSpec,
  type SupervisorConfig,
} from './decide.ts'

const ENGINE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const RUN_LOOP = join(ENGINE_DIR, 'src', 'run-loop.ts')
const LOG_DIR = join(homedir(), 'Library', 'Logs', 'treadle')
const RECENT_QUESTION_MIN = 120
const MAINTAIN_EVERY_MIN = 60

type LoopState = {
  strikes: number
  /** A clean exit is the loop's own decision; hold it until the next calendar start. */
  holdUntilMs: number | null
  verdictKey: string | null
  escalatedKey: string | null
  lastJournalMs: number
  lastMaintainMs: number
}

type SupervisorState = { loops: Record<string, LoopState> }

const emptyLoopState = (): LoopState => ({
  strikes: 0,
  holdUntilMs: null,
  verdictKey: null,
  escalatedKey: null,
  lastJournalMs: 0,
  lastMaintainMs: 0,
})

export function defaultSupervisorConfigPath(): string {
  return join(stateDir(), 'supervisor.json')
}

/** Read defensively: a malformed file is a machine-local mistake, not a crash. */
export function parseSupervisorConfig(text: string): SupervisorConfig {
  const raw = JSON.parse(text) as Partial<SupervisorConfig>
  const loops = Array.isArray(raw.loops) ? raw.loops : []
  return {
    tickSeconds:
      typeof raw.tickSeconds === 'number' && raw.tickSeconds > 0
        ? raw.tickSeconds
        : DEFAULT_TICK_SECONDS,
    strikesBeforeEscalate:
      typeof raw.strikesBeforeEscalate === 'number' ? raw.strikesBeforeEscalate : DEFAULT_STRIKES,
    maintainWhenDown: raw.maintainWhenDown !== false,
    loops: loops.filter(
      (loop): loop is LoopSpec => typeof loop?.name === 'string' && typeof loop?.repo === 'string',
    ),
  }
}

export function loadSupervisorConfig(path: string): SupervisorConfig {
  if (!existsSync(path)) {
    // No config means no loops: a supervisor that invents work is worse than one
    // that does nothing.
    return { loops: [] }
  }
  return parseSupervisorConfig(readFileSync(path, 'utf8'))
}

function nowMs(): number {
  return Date.now()
}

/** Next 06:05 local, the designed restart the plists used to provide. */
function nextCalendarStart(from: number): number {
  const next = new Date(from)
  next.setHours(6, 5, 0, 0)
  if (next.getTime() <= from) next.setDate(next.getDate() + 1)
  return next.getTime()
}

function pendingQuestionAgeMin(dir: string): number | null {
  try {
    const questions = join(dir, 'questions')
    const answers = join(dir, 'answers')
    const names = readdirSyncSafe(questions).filter((name) => name.endsWith('.json'))
    let oldest: number | null = null
    for (const name of names) {
      if (existsSync(join(answers, name))) continue
      const age = (nowMs() - statMs(join(questions, name))) / 60_000
      if (age > RECENT_QUESTION_MIN) continue
      if (oldest === null || age > oldest) oldest = age
    }
    return oldest
  } catch {
    return null
  }
}

/** Age of an outstanding tool call in the newest session log, if any. */
function stuckToolMinutes(treadleDir: string): number | null {
  const sessions = join(treadleDir, 'sessions')
  const names = readdirSyncSafe(sessions).filter((name) => name.endsWith('.jsonl'))
  if (names.length === 0) return null
  let newest = 0
  let newestPath = ''
  for (const name of names) {
    const mtime = statMs(join(sessions, name))
    if (mtime > newest) {
      newest = mtime
      newestPath = join(sessions, name)
    }
  }
  try {
    const lines = readFileSync(newestPath, 'utf8').trimEnd().split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const event = (JSON.parse(lines[i] as string) as { event?: { type?: string } }).event
      if (event?.type === 'turn_end' || event?.type === 'agent_end') return null
      if (event?.type?.startsWith('tool_execution')) {
        return event.type === 'tool_execution_start' || event.type === 'tool_execution_update'
          ? (nowMs() - newest) / 60_000
          : null
      }
    }
  } catch {
    return null
  }
  return null
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function statMs(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** The facts for one loop: the same surface `pnpm status` reads, minus gh. */
export async function gatherFacts(
  spec: LoopSpec,
  state: LoopState,
  options?: { stateDirRoot?: string },
): Promise<LoopFacts & { configError?: string }> {
  const repoDir = resolve(spec.repo)
  const configPath = spec.config ?? join(repoDir, 'loop.config.ts')
  const treadleDir = join(repoDir, '.treadle')
  const lock = await lockInfo(repoDir, options?.stateDirRoot)
  const pending = pendingQuestionAgeMin(stateDir())
  const stuck = stuckToolMinutes(treadleDir)
  const lastSession = await lastSessionMs(treadleDir)
  let actionable = 0
  let working = 0
  let unfinished = 0
  let trackerError: string | undefined
  let configError: string | undefined
  try {
    const config = await loadConfig(configPath)
    const adapter = adapterFor(repoDir, config)
    actionable = (await adapter.listReady()).length
    const all = await adapter.listAll()
    working = all.filter((issue) => issue.state === 'working').length
    unfinished = all.filter((issue) => issue.state !== 'done').length
  } catch (error) {
    // A bad config is not a tracker outage and must not read as "drained".
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('LINEAR_API_KEY') || message.includes('unavailable')) {
      trackerError = message
    } else {
      configError = message
    }
  }
  return {
    desired: spec.desired === true,
    running: lock.alive,
    ...(trackerError === undefined ? {} : { trackerError }),
    ...(configError === undefined ? {} : { configError }),
    lastSessionMs: lastSession,
    actionable,
    working,
    unfinished,
    pendingQuestionAgeMin: pending,
    stuckToolMinutes: stuck,
    strikes: state.strikes,
  }
}

export type SupervisorOptions = {
  config: SupervisorConfig
  /** One tick and return (tests, `--once`). */
  once?: boolean
  /** Decide and report, never spawn/kill/journal. */
  dryRun?: boolean
  /** Override the state directory root (tests). */
  stateDirRoot?: string
  /** Injectable for tests: the child-spawn surface. */
  spawnFn?: typeof spawn
  notify?: (text: string) => Promise<void>
}

export class Supervisor {
  private readonly children = new Map<string, ChildProcess>()
  private readonly state: SupervisorState
  private readonly statePath: string
  private readonly journalPath: string
  private readonly options: SupervisorOptions
  private stop = false

  constructor(options: SupervisorOptions) {
    this.options = options
    const root = options.stateDirRoot ?? stateDir()
    this.statePath = join(root, 'supervisor-state.json')
    this.journalPath = join(root, 'supervisor-journal.md')
    this.state = this.readState()
  }

  private readState(): SupervisorState {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as SupervisorState
      return parsed.loops !== undefined ? parsed : { loops: {} }
    } catch {
      return { loops: {} }
    }
  }

  private saveState(): void {
    if (this.options.dryRun === true) return
    mkdirSync(dirname(this.statePath), { recursive: true })
    writeFileSync(this.statePath, `${JSON.stringify(this.state, null, 1)}\n`)
  }

  private loopState(name: string): LoopState {
    this.state.loops[name] ??= emptyLoopState()
    return this.state.loops[name] as LoopState
  }

  private journal(row: string): void {
    if (this.options.dryRun === true) return
    mkdirSync(dirname(this.journalPath), { recursive: true })
    const stamp = new Date(nowMs()).toISOString()
    appendFileSync(this.journalPath, `| ${stamp} | ${row.replace(/\s+/g, ' ').trim()} |\n`)
  }

  private async notifyFor(spec: LoopSpec, decision: Decision): Promise<void> {
    const notify = this.options.notify
    if (notify !== undefined) {
      await notify(`[${spec.name}] ${decision.verdict}: ${decision.reason}`).catch(() => undefined)
      return
    }
    console.log(`[${spec.name}] ${decision.verdict}: ${decision.reason}`)
    try {
      if (!(await telePiConfigExists())) return
      const telePi = await loadTelePiConfig()
      await sendTelegramMessage(telePi, `Treadle ${spec.name}: ${decision.reason}`)
    } catch (error) {
      console.warn(`telegram notify failed: ${String(error)}`)
    }
  }

  private spawnLoop(spec: LoopSpec): void {
    if (this.options.dryRun === true) return
    mkdirSync(LOG_DIR, { recursive: true })
    const out = openSync(join(LOG_DIR, `${spec.name}-loop.out.log`), 'a')
    const err = openSync(join(LOG_DIR, `${spec.name}-loop.err.log`), 'a')
    const args = [
      RUN_LOOP,
      '--repo',
      resolve(spec.repo),
      ...(spec.channel === undefined ? [] : ['--channel', spec.channel]),
    ]
    const child = (this.options.spawnFn ?? spawn)(process.execPath, args, {
      stdio: ['ignore', out, err],
      env: { ...process.env, TREADLE_SUPERVISED: '1' },
      cwd: ENGINE_DIR,
    })
    const name = spec.name
    child.on('exit', (code) => {
      this.children.delete(name)
      const state = this.loopState(name)
      if (code === 0) {
        // A clean exit is the loop stopping itself (nightly cap, circuit breaker,
        // Stop answer). Restarting would undo the decision — the plists only got
        // away with it because StartCalendarInterval waited until 06:05.
        state.holdUntilMs = nextCalendarStart(nowMs())
        state.strikes = 0
        this.journal(
          `[${name}] exited cleanly; holding until ${new Date(state.holdUntilMs).toISOString()}`,
        )
      } else {
        this.journal(`[${name}] exited with ${code}; the sweep will restart it`)
      }
      this.saveState()
    })
    this.children.set(name, child)
    this.journal(`[${name}] started (pid ${child.pid ?? '?'})`)
  }

  private stopLoop(spec: LoopSpec): void {
    const child = this.children.get(spec.name)
    if (child === undefined || this.options.dryRun === true) return
    this.journal(`[${spec.name}] stopping`)
    child.kill('SIGTERM')
  }

  /** One sweep. Returns the decisions so a dry run can print them. */
  async tick(): Promise<Array<{ spec: LoopSpec; decision: Decision }>> {
    const out: Array<{ spec: LoopSpec; decision: Decision }> = []
    const now = nowMs()
    for (const spec of this.options.config.loops) {
      const state = this.loopState(spec.name)
      const facts = await gatherFacts(spec, state, {
        ...(this.options.stateDirRoot === undefined
          ? {}
          : { stateDirRoot: this.options.stateDirRoot }),
      })
      if (facts.configError !== undefined) {
        const decision: Decision = {
          verdict: 'unavailable',
          action: 'hold',
          reason: `config unreadable — ${facts.configError}`,
          idleMinutes: null,
          notify: true,
        }
        out.push({ spec, decision })
        continue
      }
      // A held clean exit is not a crash: nothing to do until its time.
      const held = state.holdUntilMs !== null && now < state.holdUntilMs
      const decision = held
        ? ({
            verdict: 'stopped',
            action: 'hold',
            reason: `clean exit; next start ${new Date(state.holdUntilMs as number).toISOString()}`,
            idleMinutes: null,
            notify: false,
          } as Decision)
        : decide(facts, {
            maxStrikes: this.options.config.strikesBeforeEscalate ?? DEFAULT_STRIKES,
          })
      out.push({ spec, decision })

      // Strikes reset when the loop wrote a session since the last restart: it is
      // making progress, so the two-strike cap is about this stall, not its life.
      const progress =
        facts.lastSessionMs !== null &&
        state.lastJournalMs > 0 &&
        facts.lastSessionMs > state.lastJournalMs
      if (progress && state.strikes > 0 && decision.action !== 'restart') state.strikes = 0
      if (decision.action === 'escalate') {
        const key = `${decision.verdict}:${facts.actionable}:${facts.working}`
        if (state.escalatedKey !== key) {
          state.escalatedKey = key
          this.journal(`[${spec.name}] **escalating** — ${decision.reason}`)
          if (decision.notify) await this.notifyFor(spec, decision)
        }
      } else if (decision.action !== 'hold') {
        state.escalatedKey = null
      }

      // Journal transitions and actions, not every tick.
      const verdictKey = `${decision.verdict}: ${decision.reason}`
      const heartbeat = now - state.lastJournalMs >= 60 * 60_000
      const acting = decision.action !== 'hold' && decision.action !== 'maintain'
      if (verdictKey !== state.verdictKey || heartbeat || acting) {
        state.verdictKey = verdictKey
        state.lastJournalMs = now
        this.journal(`[${spec.name}] ${decision.verdict} — ${decision.reason}`)
      }
      if (decision.notify && (acting || decision.verdict === 'unavailable')) {
        await this.notifyFor(spec, decision)
      }

      if (decision.action === 'start') {
        if (facts.desired && !this.children.has(spec.name)) {
          if (state.strikes >= (this.options.config.strikesBeforeEscalate ?? DEFAULT_STRIKES)) {
            // Already escalated; do not keep spawning.
          } else {
            state.strikes += 1
            this.spawnLoop(spec)
          }
        }
      } else if (decision.action === 'restart') {
        state.strikes += 1
        this.stopLoop(spec)
        this.journal(
          `[${spec.name}] restart ${state.strikes}/${this.options.config.strikesBeforeEscalate ?? DEFAULT_STRIKES}`,
        )
      } else if (decision.action === 'stop') {
        this.stopLoop(spec)
      } else if (decision.action === 'maintain') {
        const due = now - state.lastMaintainMs >= MAINTAIN_EVERY_MIN * 60_000
        if (facts.desired && due && this.options.config.maintainWhenDown !== false) {
          state.lastMaintainMs = now
          if (this.options.dryRun !== true) {
            try {
              const config = await loadConfig(
                spec.config ?? join(resolve(spec.repo), 'loop.config.ts'),
              )
              // Never while the loop owns it: the loop's own maintenance is the
              // merger that matters, and this is the backup for when it is down.
              if (!facts.running) {
                await maintenance({
                  repoDir: resolve(spec.repo),
                  config,
                  notify: async (text) =>
                    this.notifyFor(spec, {
                      verdict: 'drained',
                      action: 'maintain',
                      reason: text,
                      idleMinutes: null,
                      notify: false,
                    }),
                  withLock: true,
                })
              }
            } catch (error) {
              this.journal(`[${spec.name}] maintenance failed — ${String(error).slice(0, 160)}`)
            }
          }
        }
      }
      this.saveState()
    }
    return out
  }

  /** The long-lived loop: tick, sleep, tick — one clock for every loop. */
  async run(): Promise<void> {
    while (!this.stop) {
      try {
        await this.tick()
      } catch (error) {
        console.error(`supervisor tick failed: ${String(error)}`)
      }
      await new Promise((resolvePromise) =>
        setTimeout(
          resolvePromise,
          (this.options.config.tickSeconds ?? DEFAULT_TICK_SECONDS) * 1000,
        ),
      )
    }
  }

  shutdown(): void {
    this.stop = true
    for (const child of this.children.values()) child.kill('SIGTERM')
  }
}
