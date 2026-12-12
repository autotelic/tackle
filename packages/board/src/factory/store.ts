import { Data } from "effect"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { allocatePortBlock, claimPortBlock, type PortBlock as PortBlockValue } from "./ports.ts"

/** The phases a workstream can be in. `blocked` is a state, never a crash. */
export const Phase = Schema.Literals(["reconcile", "build", "compress", "land", "blocked", "done"])
export type Phase = typeof Phase.Type

export const Gate = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
})

export const Gates = Schema.Struct({
  perPass: Schema.Array(Gate),
  onReady: Schema.Array(Gate),
})

/**
 * The room a workstream's passes run in.
 *
 * A reference, never a second worktree: `path` is the adopted checkout and
 * `docs/workstream.md` rule 2 says it never changes, so a binding whose room resolves to a
 * different directory is refused rather than silently becoming the place the worker runs.
 */
export const RoomBinding = Schema.Struct({
  id: Schema.String,
  root: Schema.String,
})
export type RoomBinding = typeof RoomBinding.Type

/**
 * The four things a finished pass can be, as the session that started it hears them.
 *
 * They are four different questions: did it finish (done), does a human have to answer
 * (blocked, gate), did it break (failed). A pass is one of them, never a sentence.
 */
export const NotifyOutcome = Schema.Literals(["done", "blocked", "gate", "failed"])
export type NotifyOutcome = typeof NotifyOutcome.Type

/**
 * Where a finished pass reports: one Pi/intercom session, and which outcomes it wants.
 *
 * `factory status` is pull; this is the push edge that stops the chief asking every ten
 * minutes. Absent is a workstream nobody is told about, which is what every record written
 * before this field is.
 */
export const Notify = Schema.Struct({
  session: Schema.String,
  outcomes: Schema.optional(Schema.Array(NotifyOutcome)),
  /** Where the notice goes: the local intercom adapter, or the board extension. */
  transport: Schema.optional(Schema.Literals(["intercom", "board"])),
})
export type Notify = typeof Notify.Type

/**
 * Every outcome notifies unless the record narrows it.
 *
 * All four by default because a pass already ends rarely: at most one message per pass is
 * written, so "done" is one line at the end of the pass that finished the work, not a stream.
 * A chief that wants attention only passes `--notify-outcomes blocked,gate,failed`.
 */
export const defaultNotifyOutcomes: ReadonlyArray<NotifyOutcome> = [
  "done",
  "blocked",
  "gate",
  "failed",
]

/**
 * The four reserved ports a workstream's stack will bind.
 *
 * Optional because every record written before the ledger has none, and reading one must not
 * fail. Allocation happens once, at claim time, and is persisted: a block is never re-derived
 * from the workstream's position, because a sibling leaving must not shift it.
 */
export const PortBlock = Schema.Struct({
  ui: Schema.Finite,
  rest: Schema.Finite,
  db: Schema.Finite,
  proxy: Schema.Finite,
})
export type PortBlock = typeof PortBlock.Type

/**
 * Where a workstream's bench actually runs.
 *
 * Placement is observed from the stack, not derived from the workstream's position: a bench
 * can move to another backend or host port without changing the branch. `domain` is the app's
 * own host name; the port is the front door the machine proxy publishes.
 */
export const BenchPlacement = Schema.Struct({
  id: Schema.String,
  backend: Schema.Literals(["local", "archil", "e2b"]),
  arch: Schema.Literals(["arm64", "amd64"]),
  hostPort: Schema.Finite,
  domain: Schema.optional(Schema.String),
})
export type BenchPlacement = typeof BenchPlacement.Type

/**
 * Decode placement defensively: a record written by an older board, or a field half-written by
 * a crash, is a workstream with no bench yet, never an unreadable workstream.
 */
export const benchOf = (value: unknown): BenchPlacement | undefined => {
  if (!Schema.is(BenchPlacement)(value)) return undefined
  if (value.id === "") return undefined
  if (!Number.isInteger(value.hostPort) || value.hostPort < 1 || value.hostPort > 65_535)
    return undefined
  return value.domain === "" ? { ...value, domain: undefined } : value
}

/** A generation is a commit-ish or snapshot name; a malformed value is simply absent. */
export const generationOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

/**
 * How the fleet dispatcher ranks this workstream against the others.
 *
 * `high` is for the parent workstream that carries the base branch: its passes unblock the
 * children whose branches rebase onto it, so one of its passes is worth more than an ordinary
 * repo's turn. Absent is `normal` — every record written before this field.
 */
export const SchedulingPriority = Schema.Literals(["normal", "high", "critical"])
export type SchedulingPriority = typeof SchedulingPriority.Type

/** The record's priority, with an unwritten field read as `normal`. */
export const schedulingPriorityOf = (record: {
  readonly schedulingPriority?: SchedulingPriority | undefined
}): SchedulingPriority => record.schedulingPriority ?? "normal"

export const Workstream = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  project: Schema.String,
  linearProjectId: Schema.optional(Schema.String),
  linearUrl: Schema.optional(Schema.String),
  worker: Schema.optional(Schema.String),
  /** The room this workstream's passes occupy; absent is a workstream with no room. */
  room: Schema.optional(RoomBinding),
  /** The reserved {ui, rest, db, proxy} block; absent is a workstream with no stack yet. */
  ports: Schema.optional(PortBlock),
  /**
  /**
   * The bench placement. Unknown rather than a Struct here because placement is read
   * defensively below: one bad field must not make the whole workstream unreadable.
   */
  bench: Schema.optional(Schema.Unknown),
  /** The generation a conversation or bench is pinned to; malformed is absent. */
  generation: Schema.optional(Schema.Unknown),
  /**
   * The fixture a pass needs before it can do anything: a port that must answer, and the command
   * that makes it. A block is an allocation; this is a fact about the repository, declared by
   * whoever knows it — which is why it is not inferred from a convention.
   */
  fixture: Schema.optional(
    Schema.Struct({
      host: Schema.optional(Schema.String),
      port: Schema.Finite,
      /** The command that brings it back; named in the refusal so the error is the fix. */
      start: Schema.optional(Schema.String),
      /**
       * The command that DEFINES readiness: the first thing a pass would do with the fixture
       * (`dev:generate-token <persona>`, the tour's opening query). Not a liveness check — a probe
       * that answers "is the process up" is exactly the check that passed while the app was
       * unusable. Absent means unknown, never ready.
       */
      probe: Schema.optional(Schema.String),
    }),
  ),
  /** The session a finished pass reports to; absent is a workstream nobody is told about. */
  notify: Schema.optional(Notify),
  label: Schema.String,
  repo: Schema.String,
  path: Schema.String,
  branch: Schema.String,
  head: Schema.String,
  delivery: Schema.optional(Schema.Literals(["pr", "trunk"])),
  pr: Schema.optional(Schema.Finite),
  base: Schema.String,
  baseSha: Schema.String,
  /**
   * The head the factory last *observed*, not what origin holds now.
   *
   * `head` is the local worktree sha at the last pass; `prHead` is the sha the last ship saw on
   * the branch. A session that pushes outside the factory is invisible here, and `factory status`
   * must not hit the network for 36 workstreams to find out. Read both beside `updatedAt`, and
   * never state a push gap without the `git ls-remote` line next to it.
   */
  prHead: Schema.String,
  diverged: Schema.Boolean,
  phase: Phase,
  deps: Schema.Array(Schema.String),
  lease: Schema.Struct({
    holder: Schema.String,
    generation: Schema.Finite,
    expiresAt: Schema.optional(Schema.String),
  }),
  cursors: Schema.Struct({
    github: Schema.String,
    linear: Schema.String,
    reports: Schema.optional(Schema.String),
  }),
  budgets: Schema.Struct({
    passesPerPhase: Schema.Finite,
    wallMinutesPerPass: Schema.Finite,
    tokensPerDay: Schema.Finite,
    roundsOfChanges: Schema.Finite,
  }),
  gates: Schema.optional(Gates),
  conventions: Schema.optional(
    Schema.Struct({
      path: Schema.String,
      sha: Schema.String,
      at: Schema.String,
    }),
  ),
  readiness: Schema.optional(
    Schema.Struct({
      at: Schema.String,
      ok: Schema.Boolean,
      /** True when the gates were suspended by directive: ready, but nothing was verified. */
      skipped: Schema.optional(Schema.Boolean),
      reason: Schema.optional(Schema.String),
      head: Schema.optional(Schema.String),
      checks: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          command: Schema.String,
          /**
           * Where the check ran. `ready` over CI evidence and `ready` over a local run are not
           * the same claim: a path-filtered workflow never runs the suite, so 'ready' on such a
           * branch means a human ran it, and the record must say which.
           */
          source: Schema.optional(Schema.Literals(["ci", "local"])),
          exit: Schema.Finite,
          /** The worktree head the gate ran at: the instant this verdict describes. */
          head: Schema.optional(Schema.String),
          durationMs: Schema.Finite,
          output: Schema.String,
          failure: Schema.optional(Schema.String),
          failureKind: Schema.optional(
            Schema.Literals(["ok", "load-error", "timeout", "test-timeout", "failed"]),
          ),
          failures: Schema.optional(Schema.Array(Schema.String)),
          timeoutMs: Schema.optional(Schema.Finite),
        }),
      ),
    }),
  ),
  autonomy: Schema.Array(Schema.String),
  schedulingPriority: Schema.optional(SchedulingPriority),
  desk: Schema.Array(Schema.Unknown),
  sources: Schema.optional(
    Schema.Array(Schema.Struct({ kind: Schema.Literal("reports"), dir: Schema.String })),
  ),
  protectedPaths: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Kinds whose events are not queued for this workstream, with the reason and who set it.
   *
   * A workstream whose queue was a third its own Linear writes needs this. It is a pattern, not a
   * mute: the suppression is counted and reported at every poll, and the record carries why.
   */
  /**
   * Refuse a pass whose dirty paths no earlier receipt explains, even when the daemon is running
   * in observation mode. A workstream that has been swept three times wants the guard, not the
   * fleet's default.
   */
  strictDirty: Schema.optional(Schema.Boolean),
  /**
   * Paths this stream may ship even though another live workstream touched them. A shared handler
   * named once, with a reason, beats `FACTORY_ALLOW_FOREIGN=1`, which disables the guard for every
   * path in the pass.
   */
  allowForeignPaths: Schema.optional(Schema.Array(Schema.String)),
  /**
   * PR numbers that must land before this one.
   *
   * Not the same as `base`. A branch can sit several hops down the stack — project-creation's PR
   * is based on projects-list, which is based on permissions — so what a human sequences is the
   * TRANSITIVE order (#1862 → #1875 → #1943), and the immediate base names only one hop of it.
   *
   * A stream blocked by a base is blocked by an order, not by work. The field exists so that
   * order is readable from the record instead of rediscovered by every pass.
   *
   * And `no checks reported` is a human reading, not an event: an empty rollup emits nothing, so
   * a draft cannot manufacture a red check to chase.
   */
  mergeAfter: Schema.optional(Schema.Array(Schema.Number)),
  ignore: Schema.optional(
    Schema.Struct({
      /** One pattern, or an exact event id. `kinds` is a list of the same patterns. */
      kind: Schema.optional(Schema.String),
      kinds: Schema.optional(Schema.Array(Schema.String)),
      reason: Schema.String,
      by: Schema.String,
      at: Schema.String,
    }),
  ),
  checkpoint: Schema.Struct({
    sha: Schema.String,
    ref: Schema.String,
    at: Schema.String,
    pushed: Schema.Boolean,
  }),
  createdAt: Schema.String,
  updatedAt: Schema.String,
})
type WorkstreamRecord = typeof Workstream.Type

/** The record as callers see it: placement and generation are normalized, never raw. */
export type Workstream = Omit<WorkstreamRecord, "bench" | "generation"> & {
  readonly bench?: BenchPlacement | undefined
  readonly generation?: string | undefined
}

export class WorkstreamDecodeError extends Data.TaggedError("WorkstreamDecodeError")<{
  readonly path: string
  readonly detail: string
}> {}

export interface Facts {
  readonly project: string
  readonly linearProjectId?: string | undefined
  readonly linearUrl?: string | undefined
  readonly worker?: string | undefined
  readonly room?: RoomBinding | undefined
  readonly ports?: PortBlock | undefined
  readonly bench?: BenchPlacement | undefined
  readonly generation?: string | undefined
  readonly notify?: Notify | undefined
  readonly label: string
  readonly repo: string
  readonly path: string
  readonly branch: string
  readonly head: string
  readonly delivery: "pr" | "trunk"
  readonly pr: number | undefined
  readonly sources?: ReadonlyArray<{ readonly kind: "reports"; readonly dir: string }> | undefined
  readonly base: string
  readonly baseSha: string
  readonly prHead: string
  readonly phase: Phase
  readonly at: string
  readonly checkpoint: Workstream["checkpoint"]
}

/** The root for workstream records, outside every governed repository. */
export const factoryHome = (): string => process.env.FACTORY_HOME ?? join(homedir(), ".factory")

/** The one-landing-at-a-time lock, shared by ready and the pass kernel. */
export const landingLock = (home?: string | undefined): string =>
  join(home ?? factoryHome(), "ready.lock")

/**
 * The directory holding every workstream record.
 *
 * @param home - the factory home, defaults to FACTORY_HOME or ~/.factory.
 * @returns the workstreams directory.
 */
export const workstreamDir = (home: string = factoryHome()): string => join(home, "workstreams")

/**
 * The file for one workstream record.
 *
 * @param input - the workstream id and optional home.
 * @returns the record path.
 */
export const workstreamFile = (input: {
  readonly id: string
  readonly home?: string | undefined
}): string => join(workstreamDir(input.home), input.id + ".json")

const normalize = (record: WorkstreamRecord): Workstream => {
  const bench = benchOf(record.bench)
  const generation = generationOf(record.generation)
  const { bench: _bench, generation: _generation, ...rest } = record
  return {
    ...rest,
    ...(bench === undefined ? {} : { bench }),
    ...(generation === undefined ? {} : { generation }),
  }
}

const decode = (input: { readonly text: string; readonly path: string }): Workstream => {
  const decoded = Schema.decodeResult(Schema.fromJsonString(Workstream))(input.text)
  if (Result.isFailure(decoded))
    throw new WorkstreamDecodeError({ path: input.path, detail: String(decoded.failure) })
  return normalize(decoded.success)
}

/** Read one workstream; absence is undefined, malformed is a typed error. */
export const readWorkstream = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<Workstream | undefined> => {
  const path = workstreamFile(input)
  const text = await readFile(path, "utf8").catch(() => undefined)
  return text === undefined ? undefined : decode({ text, path })
}

/** A record the board could not decode; it must be visible, not silently absent. */
export interface WorkstreamIssue {
  readonly id: string
  readonly path: string
  readonly detail: string
}

/** Every record that failed to decode, in file order. */
export const listWorkstreamIssues = async (input?: {
  readonly home?: string | undefined
}): Promise<ReadonlyArray<WorkstreamIssue>> => {
  const dir = workstreamDir(input?.home)
  const names = await readdir(dir).catch(() => [])
  const issues: Array<WorkstreamIssue> = []
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    if (!name.endsWith(".json")) continue
    const text = await readFile(join(dir, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const decoded = Schema.decodeResult(Schema.fromJsonString(Workstream))(text)
    if (Result.isSuccess(decoded)) continue
    issues.push({
      id: name.slice(0, -5),
      path: join(dir, name),
      detail: String(decoded.failure).slice(0, 500),
    })
  }
  return issues
}

/** Every decodable workstream, in id order; one malformed file does not hide the rest. */
export const listWorkstreams = async (input?: { readonly home?: string | undefined }) => {
  const dir = workstreamDir(input?.home)
  const names = await readdir(dir).catch(() => [])
  const records: Array<Workstream> = []
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    if (!name.endsWith(".json")) continue
    const text = await readFile(join(dir, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const decoded = Schema.decodeResult(Schema.fromJsonString(Workstream))(text)
    if (Result.isSuccess(decoded)) records.push(normalize(decoded.success))
  }
  return records
}

/** Bind a workstream to the bench the control repo deployed. Placement is a record fact. */
export const bindBench = async (input: {
  readonly id: string
  readonly bench: BenchPlacement
  readonly home?: string | undefined
  readonly at?: string | undefined
}): Promise<Workstream | undefined> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined) return undefined
  const next: Workstream = {
    ...record,
    bench: input.bench,
    updatedAt: input.at ?? new Date().toISOString(),
  }
  // Binding is an operator write: a pass's stale copy must not restore the old placement.
  await writeWorkstream({ record: next, home: input.home, control: true })
  return next
}

/** Write atomically: a crash never leaves a half record. */
/**
 * The fields an operator owns, not a pass.
 *
 * A pass holds its record for minutes; anything a human sets in that window must survive the
 * pass's stale write. This list is the mechanism: `ignore`, `strictDirty`, `worker`, the
 * Linear link and `deps` were missing from it, so a policy set mid-pass vanished while the CLI
 * had already printed success. A field that is not listed here is a field a pass may clobber.
 */
export const OPERATOR_OWNED = [
  "budgets",
  "room",
  "bench",
  "generation",
  "fixture",
  "notify",
  "conventions",
  "readiness",
  "autonomy",
  "schedulingPriority",
  "protectedPaths",
  "ignore",
  "strictDirty",
  "worker",
  "linearProjectId",
  "linearUrl",
  "deps",
] as const satisfies ReadonlyArray<keyof Workstream>

/**
 * Fields a pass owns, so a stale write may move them and a fresh one may advance them.
 *
 * These are merged only when the pass's copy is older than the file. `phase` is here because a
 * pass blocks and unblocks by writing it; `cursors` because a ship advances them. Everything in
 * OPERATOR_OWNED is merged unconditionally instead: a pass stamps `updatedAt` with its own clock
 * while carrying a copy taken at pass start, so "newer timestamp" does not mean "later read",
 * and a control set during the pass was being clobbered by a pass that claimed to be newer.
 */
export const PASS_OWNED = [
  "ports",
  "desk",
  "phase",
  "cursors",
  "gates",
] as const satisfies ReadonlyArray<keyof Workstream>

export const writeWorkstream = async (input: {
  readonly record: Workstream
  readonly home?: string | undefined
  /** Operator writes are authoritative even if a pass wrote a later timestamp. */
  readonly control?: boolean | undefined
}): Promise<void> => {
  await mkdir(workstreamDir(input.home), { recursive: true })
  const current = await readWorkstream({ id: input.record.id, home: input.home })
  // A pass holds its start record for minutes. If an operator edited settings while it ran,
  // the pass must merge them back rather than clobber them with its stale copy. The pass owns
  // head/checkpoint/PR fields; the operator owns the controls here.
  const stale =
    input.control !== true &&
    current !== undefined &&
    Date.parse(current.updatedAt) > Date.parse(input.record.updatedAt)
  // Merged from the list, not written field by field: a new operator control added to
  // OPERATOR_OWNED is protected by construction, and a test asserts the list has a fixture for
  // every key, so the next field fails a test instead of vanishing during a pass.
  const operator: Partial<Workstream> =
    current === undefined || input.control === true
      ? {}
      : (Object.fromEntries(
          OPERATOR_OWNED.map((key) => [key, current[key]]),
        ) as Partial<Workstream>)
  const passOwned: Partial<Workstream> =
    stale && current !== undefined
      ? (Object.fromEntries(PASS_OWNED.map((key) => [key, current[key]])) as Partial<Workstream>)
      : {}
  const record: Workstream =
    current === undefined || input.control === true
      ? input.record
      : {
          ...input.record,
          ...operator,
          ...passOwned,
          // A block is allocated once: a pass that started before the allocation must not publish
          // a record without one, so the operator's absence does not erase it.
          ports: current.ports ?? input.record.ports,
          updatedAt: input.record.updatedAt,
        }
  const path = workstreamFile({ id: record.id, home: input.home })
  const temporary = path + ".tmp"
  await writeFile(temporary, JSON.stringify(record, null, 2) + "\n")
  await rename(temporary, path)
}

/**
 * A path as the filesystem names it.
 *
 * Adoption, the branch guard and the room binding all ask "is this the same checkout", so they
 * compare paths one way: realpath, never string equality.
 */
export const canonicalPath = (path: string): string => {
  // SAFETY: realpath is a filesystem boundary; a missing path is resolved lexically.
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Find a workstream that already owns this path or this PR.
 *
 * @param input - the records and the candidate path, repo and PR.
 * @returns the owner, or none when both are free.
 */
export type Collision = Data.TaggedEnum<{
  readonly Free: {}
  readonly Owned: { readonly workstream: Workstream }
}>

const Collision = Data.taggedEnum<Collision>()

/**
 * The workstream that owns a worktree path, if any. Adoption and the branch guard both ask
 * this question, so they compare paths one way: realpath, not string equality.
 *
 * @param input - the records and the worktree path.
 * @returns Owned with the record, or Free when no record governs the path.
 */
export const ownerOfPath = (input: {
  readonly records: ReadonlyArray<Workstream>
  readonly path: string
}): Collision => {
  const path = canonicalPath(input.path)
  const found = input.records.find((record) => canonicalPath(record.path) === path)
  return found === undefined ? Collision.Free() : Collision.Owned({ workstream: found })
}

/**
 * Find a workstream that already owns this path or this PR.
 *
 * @param input - the records and the candidate path, repo and PR.
 * @returns Free, or the owning workstream.
 */
export const collision = (input: {
  readonly records: ReadonlyArray<Workstream>
  readonly path: string
  readonly repo: string
  readonly branch: string
  readonly pr: number | undefined
}): Collision => {
  const pathOwner = ownerOfPath({ records: input.records, path: input.path })
  if (pathOwner._tag === "Owned") return pathOwner
  const found = input.records.find(
    (record) =>
      (input.pr !== undefined && record.repo === input.repo && record.pr === input.pr) ||
      (record.repo === input.repo && record.branch === input.branch),
  )
  return found === undefined ? Collision.Free() : Collision.Owned({ workstream: found })
}

/**
 * Give a workstream its port block, once.
 *
 * The block already on the record wins; otherwise the first block free of every other
 * workstream's is allocated. Both paths check the sibling blocks, so a hand-written record
 * cannot steal a port either. The record is written before the block is used, which is what
 * makes the reservation real.
 *
 * @param input - the record to reserve for and optional factory home.
 * @returns the record as persisted, now carrying its block.
 */
export const reservePortBlock = async (input: {
  readonly record: Workstream
  readonly home?: string | undefined
}): Promise<Workstream> => {
  const records = await listWorkstreams({ home: input.home })
  const others = records
    .filter((record) => record.id !== input.record.id && record.ports !== undefined)
    .map((record) => record.ports as PortBlockValue)
  const ports =
    input.record.ports === undefined
      ? allocatePortBlock(others)
      : claimPortBlock(input.record.ports, others)
  // A declared fixture wins; otherwise the block's db port is the fact the record now knows.
  const record: Workstream = {
    ...input.record,
    ports,
    ...(input.record.fixture === undefined ? { fixture: { port: ports.db } } : {}),
  }
  await writeWorkstream({ record, home: input.home })
  return record
}

/** Build a record from observed git/PR facts. */
export const recordOf = (input: { readonly id: string; readonly facts: Facts }): Workstream => ({
  version: 1,
  id: input.id,
  project: input.facts.project,
  linearProjectId: input.facts.linearProjectId,
  linearUrl: input.facts.linearUrl,
  worker: input.facts.worker,
  room: input.facts.room,
  ports: input.facts.ports,
  bench: input.facts.bench,
  generation: input.facts.generation,
  notify: input.facts.notify,
  label: input.facts.label,
  repo: input.facts.repo,
  path: resolve(input.facts.path),
  branch: input.facts.branch,
  head: input.facts.head,
  delivery: input.facts.delivery,
  pr: input.facts.pr,
  base: input.facts.base,
  baseSha: input.facts.baseSha,
  prHead: input.facts.prHead,
  diverged: input.facts.head !== input.facts.prHead,
  phase: input.facts.phase,
  deps: [],
  lease: { holder: process.env.HOSTNAME ?? "local", generation: 1 },
  cursors: {
    github: input.facts.delivery === "trunk" ? input.facts.at : "",
    linear: "",
    reports: input.facts.delivery === "trunk" ? input.facts.at : undefined,
  },
  budgets: {
    // A hard ceiling, not a normal stop: progress is judged by the receipt signature. It is
    // deliberately high so a productive branch never turns a human into a budget button.
    passesPerPhase: 100,
    wallMinutesPerPass: 30,
    tokensPerDay: 0,
    roundsOfChanges: 2,
  },
  // Build-only by default. Verification is declared onReady, not run per commit.
  gates: { perPass: [], onReady: [] },
  autonomy: ["comment", "label", "push", "pr-body", "rebase", "ci-fix", "adopt-commits"],
  desk: [],
  sources:
    input.facts.delivery === "trunk"
      ? (input.facts.sources ?? [{ kind: "reports" as const, dir: "~/.factory/reports" }])
      : undefined,
  protectedPaths:
    input.facts.delivery === "trunk"
      ? [
          ".jig-baseline.json",
          "jig.config.json",
          "package.json",
          "pnpm-workspace.yaml",
          "oxlint.config.ts",
          "packages/board/src/factory/**",
        ]
      : undefined,
  checkpoint: input.facts.checkpoint,
  createdAt: input.facts.at,
  updatedAt: input.facts.at,
})
