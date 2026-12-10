import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { Option } from "effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { activityOf } from "./activity.ts"
import {
  appendEvent,
  appendEvents,
  consumeEvents,
  readEvents,
  reopenEvents,
  provenanceOf,
  Provenance,
  type Event,
} from "./events.ts"
import {
  isProtectedPath,
  latestLinearWrites,
  passesUsed,
  runPass,
  type PassOutcome,
} from "./kernel.ts"
import { readWorkstream, writeWorkstream, type Workstream } from "./store.ts"
import { answerDesk, listAnswers, listDesk, raiseDesk, readDesk } from "./desk.ts"
import { Report } from "./report.ts"

/** A source event already normalized to the shape the kernel consumes. */
export const WatchEvent = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  at: Schema.String,
  payload: Schema.Unknown,
  headSha: Schema.optional(Schema.String),
  actor: Schema.optional(Schema.String),
  provenance: Schema.optional(Provenance),
})
export type WatchEvent = typeof WatchEvent.Type

const Check = Schema.Struct({
  __typename: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  context: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  detailsUrl: Schema.optional(Schema.NullOr(Schema.String)),
  workflowName: Schema.optional(Schema.NullOr(Schema.String)),
  targetUrl: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
})

const Github = Schema.Struct({
  headRefOid: Schema.String,
  baseRefOid: Schema.optional(Schema.String),
  mergeable: Schema.optional(Schema.String),
  mergeStateStatus: Schema.optional(Schema.String),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  mergedAt: Schema.optional(Schema.NullOr(Schema.String)),
  mergeCommit: Schema.optional(Schema.NullOr(Schema.Struct({ oid: Schema.String }))),
  statusCheckRollup: Schema.optional(Schema.NullOr(Schema.Array(Check))),
  reviews: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      state: Schema.String,
      body: Schema.optional(Schema.String),
      submittedAt: Schema.optional(Schema.String),
      author: Schema.optional(Schema.Struct({ login: Schema.String })),
    }),
  ),
  comments: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      body: Schema.String,
      createdAt: Schema.String,
      author: Schema.optional(Schema.Struct({ login: Schema.String })),
    }),
  ),
})

/** A Linear state, as itself or as the `{ name, type }` the API serializes. */
const LinearState = Schema.Union([
  Schema.String,
  Schema.Struct({ name: Schema.String, type: Schema.optional(Schema.String) }),
])

const LinearIssue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  labels: Schema.optional(
    Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String), name: Schema.String })),
  ),
  updatedAt: Schema.String,
  priority: Schema.optional(Schema.Union([Schema.Finite, Schema.Null])),
  state: Schema.optional(LinearState),
  project: Schema.optional(Schema.Struct({ id: Schema.String, name: Schema.String })),
})

/**
 * Whether an issue belongs to this workstream's scope.
 *
 * A Linear project is not a workstream. P-AUT-128 contains N1-N11 tickets explicitly marked
 * `(external)` and handed to other workstreams; ingesting them spends this workstream's passes
 * on someone else's ticket. The excluded label is the durable form; the title/body marker is
 * the current reality of those tickets.
 */
export const linearIssueInScope = (issue: {
  readonly title: string
  readonly description?: string | undefined
  readonly labels?: ReadonlyArray<{ readonly name: string }> | undefined
}): boolean => {
  const labels = issue.labels ?? []
  if (labels.some((label) => label.name.toLowerCase() === "external")) return false
  return !/\(external\)/iu.test(issue.title) && !/\(external\)/iu.test(issue.description ?? "")
}

/**
 * Whether an issue is deliberately held out of the driver's queue.
 *
 * A hold is not a state change: the issue stays open, so the project is not retired, but the
 * driver does not spend a pass on it. It is the chief's course-change lever and the durable
 * record of "not in this wave", unlike retiring an event, which is reactive.
 */
export const linearIssueHeld = (issue: {
  readonly labels?: ReadonlyArray<{ readonly name: string }> | undefined
}): boolean =>
  (issue.labels ?? []).some((label) => {
    const name = label.name.trim().toLowerCase()
    return name === "hold" || name === "queue: hold" || name === "queue:hold"
  })

/** Linear priority order for the driver: urgent, high, medium, low, then none. */
const linearPriorityRank = (issue: { readonly priority?: number | null | undefined }): number => {
  const priority = issue.priority
  return typeof priority === "number" && priority >= 1 && priority <= 4 ? priority : 5
}

/**
 * Whether a Linear issue is closed, and therefore not work.
 *
 * Closing an issue touches `updatedAt`, so a poll that reads only the cursor wakes a pass for a
 * ticket a human already finished. The state name is the human-visible truth; the type is what
 * survives a team renaming "Done", so both are read. An issue whose state was not serialized is
 * treated as open, because dropping work is worse than one wasted pass.
 */
export const linearIssueClosed = (state: typeof LinearState.Type | undefined): boolean => {
  if (state === undefined) return false
  const name = (typeof state === "string" ? state : state.name).trim().toLowerCase()
  const type = typeof state === "string" ? undefined : state.type?.trim().toLowerCase()
  return (
    name === "done" ||
    name === "canceled" ||
    name === "cancelled" ||
    // A duplicate is closed work that exists elsewhere. Both spellings, because a team can rename
    // the state and only the type survives that; a dispatched duplicate either re-does the work or
    // rediscovers the original.
    name === "duplicate" ||
    type === "duplicate" ||
    type === "completed" ||
    type === "canceled"
  )
}

const run = (input: { readonly command: string; readonly args: ReadonlyArray<string> }) => {
  const result = spawnSync(input.command, [...input.args], { encoding: "utf8" })
  return result.status === 0 && result.error === undefined
    ? Result.succeed(result.stdout)
    : Result.fail((result.stderr || String(result.error)).trim())
}

/** Read GitHub reviews and issue comments after the cursor. */
/**
 * Whether a comment or review was written by our own account.
 *
 * A verbose PR comment comes back as a github:comment event, the pass reads it as a finding,
 * produces noWork, and a desk card opens: a pass spent reading ourselves. The identity is read
 * once per process (FACTORY_SELF_LOGIN, else gh api user); a failed read drops nothing, because
 * an unknown self must not silence a real comment.
 */
export const sameAuthor = (author: string | undefined, self: string | undefined): boolean =>
  author !== undefined && self !== undefined && author.toLowerCase() === self.toLowerCase()

let selfResolved = false
let selfLoginValue: string | undefined
const selfAccount = (): string | undefined => {
  if (selfResolved) return selfLoginValue
  selfResolved = true
  const declared = process.env["FACTORY_SELF_LOGIN"] ?? ""
  if (declared.trim() !== "") {
    selfLoginValue = declared.trim()
    return selfLoginValue
  }
  const run = spawnSync("gh", ["api", "user", "-q", ".login"], {
    encoding: "utf8",
    timeout: 5000,
  })
  const login = run.status === 0 ? (run.stdout ?? "").trim() : ""
  selfLoginValue = login === "" ? undefined : login
  return selfLoginValue
}
export const githubEvents = (input: {
  readonly record: Workstream
  readonly runGh?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
  readonly at: string
}): ReadonlyArray<WatchEvent> => {
  if (input.record.pr === undefined) return []
  const gh = input.runGh ?? ((args) => run({ command: process.env.GH_BIN ?? "gh", args }))
  const result = gh([
    "pr",
    "view",
    String(input.record.pr),
    "--repo",
    input.record.repo,
    "--json",
    "reviews,comments,headRefOid,baseRefOid,mergeable,mergeStateStatus,state,mergedAt,mergeCommit,statusCheckRollup",
  ])
  if (Result.isFailure(result)) return []
  const json = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(result.success)
  if (Result.isFailure(json)) return []
  const decoded = Schema.decodeUnknownResult(Github)(json.success)
  if (Result.isFailure(decoded)) {
    // A decode error is not "nothing happened": the whole review/comment feed would go
    // silent. Name it once per poll so the operator can see the shape that changed.
    console.error(
      "factory: github payload did not decode for " +
        input.record.id +
        ": " +
        String(decoded.failure),
    )
    return []
  }
  // A merge is the one PR state that retires the workstream. Return only that event:
  // replaying the comments and checks that led to it after the merge would ask a worker
  // to change a branch whose landing is already decided.
  if (decoded.success.state === "MERGED")
    return [
      {
        id:
          "github:merged:" +
          input.record.pr +
          ":" +
          (decoded.success.mergeCommit?.oid ?? decoded.success.headRefOid),
        kind: "merged",
        at: decoded.success.mergedAt ?? input.at,
        payload: {
          pr: input.record.pr,
          headRefOid: decoded.success.headRefOid,
          mergedAt: decoded.success.mergedAt ?? input.at,
        },
        headSha: decoded.success.headRefOid,
        actor: "github",
      },
    ]

  const since = Date.parse(input.record.cursors.github || "1970-01-01T00:00:00.000Z")
  const events: Array<WatchEvent> = []
  for (const review of decoded.success.reviews) {
    if (review.submittedAt === undefined || Date.parse(review.submittedAt) <= since) continue
    events.push({
      id: "github:review:" + review.id,
      kind: "review",
      at: review.submittedAt,
      payload: { state: review.state, body: review.body ?? "" },
      headSha: decoded.success.headRefOid,
      actor: review.author?.login,
    })
  }
  const self = selfAccount()
  let skippedOwn = 0
  for (const comment of decoded.success.comments) {
    if (Date.parse(comment.createdAt) <= since) continue
    // Our own progress comment is not a finding. Skipped at emit so it never costs a pass or a card.
    if (sameAuthor(comment.author?.login, self)) {
      skippedOwn += 1
      continue
    }
    events.push({
      id: "github:comment:" + comment.id,
      kind: "comment",
      at: comment.createdAt,
      payload: { body: comment.body },
      headSha: decoded.success.headRefOid,
      actor: comment.author?.login,
    })
  }
  if (skippedOwn > 0)
    console.log(
      "factory: " +
        input.record.id +
        " skipped " +
        String(skippedOwn) +
        " github comment(s) authored by " +
        String(self),
    )
  const checkEvent = checkEvents({
    checks: decoded.success.statusCheckRollup ?? [],
    head: decoded.success.headRefOid,
    pr: input.record.pr,
    at: input.at,
  })
  if (Option.isSome(checkEvent)) events.push(checkEvent.value)

  // A stacked child branch must hear when its parent moved. The PR base OID is the
  // dependency watermark; a new value means the child should rebase before its next pass.
  if (
    decoded.success.baseRefOid !== undefined &&
    decoded.success.baseRefOid !== input.record.baseSha
  )
    events.push({
      id: "github:parent:" + decoded.success.baseRefOid,
      kind: "parent",
      at: input.at,
      payload: {
        base: input.record.base,
        previous: input.record.baseSha,
        baseRefOid: decoded.success.baseRefOid,
      },
      headSha: decoded.success.headRefOid,
      actor: "base",
    })

  // A conflict is a state, not a review: emit it while it is true, with an id tied to the
  // head and base so a rebase or a base move makes a new event and a consumed success does
  // not wake the same conflict again.
  const mergeable = decoded.success.mergeable
  const mergeState = decoded.success.mergeStateStatus
  if (mergeable === "CONFLICTING" || mergeState === "DIRTY") {
    const base = decoded.success.baseRefOid ?? input.record.baseSha
    events.push({
      id: "github:conflict:" + decoded.success.headRefOid + ":" + base,
      kind: "merge-conflict",
      at: input.at,
      payload: {
        pr: input.record.pr,
        headRefOid: decoded.success.headRefOid,
        baseRefOid: base,
        mergeable,
        mergeStateStatus: mergeState,
      },
      headSha: decoded.success.headRefOid,
      actor: "github",
    })
  }
  return events
}

type GithubCheck = typeof Check.Type

/** One check's state in the only vocabulary the kernel needs: pending, passed, failed. */
const checkState = (check: GithubCheck): "pending" | "passed" | "failed" => {
  const conclusion = check.conclusion?.toLowerCase()
  if (conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled")
    return "failed"
  if (conclusion === "action_required" || conclusion === "startup_failure") return "failed"
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped")
    return "passed"
  const state = check.state?.toUpperCase()
  if (state === "FAILURE" || state === "ERROR") return "failed"
  if (state === "SUCCESS") return "passed"
  return "pending"
}

const checkName = (check: GithubCheck): string => check.name ?? check.context ?? "check"

/** The instant a check last changed, used both for the event clock and for its identity. */
const checkAt = (check: GithubCheck, fallback: string): string =>
  check.completedAt ?? check.updatedAt ?? check.createdAt ?? check.startedAt ?? fallback

/**
 * A check run is a state of the head, not a comment. Emit one event when the head has a
 * failure, or when every check has finished without one, and key it by the state of the
 * checks so a re-run with the same result does not wake the same pass twice.
 *
 * Pending checks are deliberately silent: a half-finished matrix is not evidence that the
 * branch is broken or ready.
 */
const checkEvents = (input: {
  readonly checks: ReadonlyArray<GithubCheck>
  readonly head: string
  readonly pr: number
  readonly at: string
}): Option.Option<WatchEvent> => {
  const noEvent = Option.none<WatchEvent>()
  if (input.checks.length === 0) return noEvent
  const states = input.checks.map((check) => checkState(check))
  const failed = input.checks.filter((_, index) => states[index] === "failed")
  const pending = states.includes("pending")
  if (failed.length === 0 && pending) return noEvent
  const state = failed.length > 0 ? "failed" : "passed"
  const latest = input.checks
    .map((check) => checkAt(check, input.at))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0]
  const signature = input.checks
    .map((check) => checkName(check) + "=" + checkState(check) + "@" + checkAt(check, ""))
    .sort((left, right) => left.localeCompare(right))
    .join("|")
  return Option.some({
    id: "github:check:" + input.head + ":" + state + ":" + signature,
    kind: "check",
    at: latest ?? input.at,
    payload: {
      pr: input.pr,
      headRefOid: input.head,
      state,
      failed: failed.map(checkName),
      failedChecks: failed.map((check) => ({
        name: checkName(check),
        detailsUrl: check.detailsUrl ?? null,
      })),
      checks: input.checks.map((check) => ({
        name: checkName(check),
        state: checkState(check),
        conclusion: check.conclusion ?? null,
        status: check.status ?? null,
        detailsUrl: check.detailsUrl ?? null,
        completedAt: check.completedAt ?? null,
      })),
    },
    headSha: input.head,
    actor: "github",
  })
}

/** Watch the base branch itself when the workstream has no PR to watch. */
export const baseEvents = (input: {
  readonly record: Workstream
  readonly runGit?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): ReadonlyArray<WatchEvent> => {
  if (input.record.delivery !== "trunk") return []
  const git =
    input.runGit ?? ((args) => run({ command: "git", args: ["-C", input.record.path, ...args] }))
  // A trunk has no PR notification; the base branch is the notification.
  git(["fetch", "origin", input.record.base])
  const remote = git(["rev-parse", "--verify", "origin/" + input.record.base])
  const ref = Result.isSuccess(remote) ? "origin/" + input.record.base : input.record.base
  const result = git(["log", "-1", "--format=%H%x00%cI%x00%an%x00%s", "--name-only", ref])
  if (Result.isFailure(result)) return []
  // The header is one NUL-separated line; --name-only writes a blank line, then one path per line.
  const [header, ...pathLines] = result.success.trim().split("\n")
  const [sha, at, author, subject] = (header ?? "").split("\u0000")
  if (sha === undefined || at === undefined) return []
  const paths = pathLines.map((line) => line.trim()).filter((line) => line !== "")
  const since = Date.parse(input.record.cursors.github || "1970-01-01T00:00:00.000Z")
  if (Date.parse(at) <= since) return []
  if (Result.isSuccess(git(["merge-base", "--is-ancestor", sha, "HEAD"]))) return []
  return [
    {
      id: "base:commit:" + sha,
      kind: "commit",
      at,
      payload: {
        sha,
        subject: subject ?? "",
        author: author ?? "",
        paths,
        protected: paths.some((path) => isProtectedPath({ record: input.record, path })),
      },
      headSha: sha,
      // The author rides in the payload; the actor stays "base" so a bot identity in the
      // commit does not silence the wake as self-authored.
      actor: "base",
    },
  ]
}

const expand = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path

/** Read report files declared as a source; a report is an event, not an inbox. */
export const reportEvents = async (input: {
  readonly record: Workstream
}): Promise<ReadonlyArray<WatchEvent>> => {
  const sources = (input.record.sources ?? []).filter((source) => source.kind === "reports")
  // A report raised before this workstream existed is history, not work.
  //
  // `cursors.reports` is written at adoption for exactly this and was read by
  // nothing: on tackle-underused-primitive, six passes consumed reports raised by
  // other workstreams three days earlier and committed them -- appending to
  // docs/feedback.md and deleting a 655-line document that had nothing to do with
  // the task. The desk reader below has the same guard for the same reason ("it
  // would wake a pass that the human had already used"); this one did not.
  const since = Date.parse(input.record.cursors.reports ?? "1970-01-01T00:00:00.000Z")
  const events: Array<WatchEvent> = []
  for (const source of sources) {
    const dir = expand(source.dir)
    const names = await readdir(dir).catch(() => [])
    for (const name of names) {
      if (!name.endsWith(".json") || name.endsWith(".answer.json")) continue
      const text = await readFile(join(dir, name), "utf8").catch(() => undefined)
      if (text === undefined) continue
      const decoded = Schema.decodeResult(Schema.fromJsonString(Report))(text)
      if (Result.isFailure(decoded)) continue
      const report = decoded.success
      if (report.workstream === input.record.id) continue
      const at = Date.parse(report.at)
      if (Number.isFinite(at) && at < since) continue
      events.push({
        id: "report:" + report.id,
        kind: "report",
        at: report.at,
        payload: report,
        actor: report.workstream,
      })
    }
  }
  return events
}

/** Read human answers to this workstream's desk items; an answer is an event. */
export const deskEvents = async (input: {
  readonly record: Workstream
  readonly home?: string | undefined
}): Promise<ReadonlyArray<WatchEvent>> => {
  const events: Array<WatchEvent> = []
  for (const answer of await listAnswers({ home: input.home })) {
    const item = await readDesk({ id: answer.item, home: input.home })
    if (item === undefined || item.workstream !== input.record.id) continue
    // An answer older than the record's last transition was already accounted for;
    // replaying it on every poll would wake a pass that the human had already used.
    if (Date.parse(answer.at) <= Date.parse(input.record.updatedAt)) continue
    events.push({
      id: "desk:" + item.id + ":" + answer.at,
      kind: "desk",
      at: answer.at,
      payload: {
        item: item.id,
        title: item.title,
        choice: answer.choice,
        by: answer.by,
        body: item.body,
      },
      actor: answer.by,
    })
  }
  return events
}

/**
 * The project's open Linear issues, or `undefined` when there is no project or no readable list.
 *
 * `undefined` is not the same as `[]`: an unreadable list is not evidence that the project is
 * finished, so only a successful empty read lets the boundary retire the workstream.
 */
const openProjectIssues = (input: {
  readonly record: Workstream
  readonly runLinear?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): ReadonlyArray<typeof LinearIssue.Type> | undefined => {
  if (input.record.linearProjectId === undefined) return undefined
  const linear = input.runLinear ?? ((args) => run({ command: "linearis", args }))
  const result = linear(["issues", "list", "--limit", "250"])
  if (Result.isFailure(result)) return undefined
  const json = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(result.success)
  if (Result.isFailure(json)) return undefined
  const decoded = Schema.decodeUnknownResult(Schema.Array(LinearIssue))(json.success)
  if (Result.isFailure(decoded)) return undefined
  return decoded.success.filter(
    (issue) =>
      issue.project?.id === input.record.linearProjectId &&
      linearIssueInScope(issue) &&
      !linearIssueClosed(issue.state),
  )
}

const issueEvent = (issue: typeof LinearIssue.Type): WatchEvent => ({
  id: "linear:issue:" + issue.id,
  kind: "issue",
  at: issue.updatedAt,
  payload: {
    identifier: issue.identifier,
    title: issue.title,
    priority: issue.priority ?? 0,
    // The timestamp this event was emitted FOR. A skip that compares the event's payload can be
    // checked later against the write list; one that re-reads the issue at dispatch drifts.
    updatedAt: issue.updatedAt,
    ...(issue.description === undefined ? {} : { description: issue.description }),
  },
  provenance: provenanceOf({
    source: "linear",
    ref: issue.identifier,
    title: issue.title,
    evidence: "Linear issue " + issue.identifier + " updated " + issue.updatedAt,
    key: "linear:issue:" + issue.id,
  }),
})

/**
 * Read the project's open Linear issues, after the cursor or the whole open set.
 *
 * A poll reads only issues updated after the workstream's Linear cursor, so a pass that already
 * saw an issue is not handed it twice. The pass boundary uses the other rule: every open issue is
 * work until it is Done, so `allOpen` drops the cursor and queues the project's whole open set.
 * The event ids are deterministic, so a re-poll cannot duplicate one.
 */
/**
 * Queue the project's open set without starting a pass.
 *
 * `watchOnce` does the same read while it is already awake, but it is one call per workstream
 * loop and that loop can be asleep, inside a pass, or behind a slow source. The daemon calls this
 * independently so "there is work but no event" cannot wait for a pass to notice it.
 *
 * @param input - the workstream, timestamp, and optional Linear reader.
 * @returns what this read queued, and how much the ignore pattern suppressed.
 */
/**
 * What a poll queued, and how much it suppressed under the workstream's ignore pattern.
 *
 * The count is returned rather than stored: a poll-time write to make a counter look tidy is the
 * wrong trade, and the number has one reader at one moment.
 */
export interface OpenSetQueued {
  readonly queued: ReadonlyArray<string>
  readonly suppressed: number
  readonly kind: string | null
}

export const queueOpenSet = async (input: {
  readonly id: string
  readonly at: string
  readonly home?: string | undefined
  readonly runLinear?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): Promise<OpenSetQueued> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined || record.linearProjectId === undefined)
    return { queued: [], suppressed: 0, kind: null }
  // Check the local queue before touching Linear. A pending task already owns the next pass;
  // a network read that cannot change that decision is pure wall time.
  const pending = (await readEvents({ id: input.id, home: input.home })).some(
    (event) => event.status === "pending" && event.kind === "task",
  )
  if (pending) return { queued: [], suppressed: 0, kind: null }
  const open = openProjectIssues({ record, runLinear: input.runLinear })
  if (open === undefined) return { queued: [], suppressed: 0, kind: null }
  // The cursor is dropped on purpose: every open issue is work until Done, which is not the same
  // as "this issue was updated since the last poll". Retiring an event therefore needs the cursor
  // moved by hand (`factory event retire` does it) and, when a workstream's own Linear writes are
  // what refills the queue, the ignore pattern below. Without that pattern nothing filters an
  // already-dismissed open issue, because `linearEvents` — the function that applies the cursor —
  // is not the path this poll takes.
  const pattern = record.ignore?.kind
  // Our own Linear writes are not new work. The cursor cannot tell 'someone else updated this'
  // from 'we commented on it a second ago', which is how one event was dispatched 934 times; a
  // pass-reported write with the API's id is the evidence the cursor lacks.
  const writes = await latestLinearWrites({ id: input.id, home: input.home })
  const ourEcho = (issue: { readonly identifier: string; readonly updatedAt: string }): boolean =>
    writes.some(
      (write) =>
        write.issue === issue.identifier && Date.parse(issue.updatedAt) <= Date.parse(write.at),
    )
  const eligible = open.filter((item) => !linearIssueHeld(item) && !ourEcho(item))
  const candidates = eligible
    .sort(
      (left, right) =>
        linearPriorityRank(left) - linearPriorityRank(right) ||
        Date.parse(left.updatedAt) - Date.parse(right.updatedAt),
    )
    .map((issue) => ({ ...issueEvent(issue), status: "pending" as const }))
  const matched =
    pattern === undefined
      ? candidates
      : candidates.filter((event) => !ignoredKind(pattern, event.id))
  // The project's own state is the authority on an issue being open, not our log.
  const closed = await retireClosedIssues({
    record,
    open,
    pending: (await readEvents({ id: input.id, home: input.home })).filter(
      (event) => event.status === "pending",
    ),
    at: input.at,
    home: input.home,
  })
  if (closed.length > 0)
    console.log("factory: " + input.id + " retired " + closed.length + " closed issue event(s)")
  const appended: Array<string> = [
    ...(await appendEvents({ id: input.id, events: matched, home: input.home })),
  ]
  // A Linear event id is stable for the issue's whole life. If a previous pass consumed it but
  // the issue is still open, appending is a no-op and the open set would stay invisible. Re-arm
  // the existing row instead; the log stays one event per issue.
  // Refresh every existing row with the current payload too: a ticket body can change while
  // the event is still pending, and a fresh payload must reach the next continuity note.
  appended.push(
    ...(await reopenEvents({
      id: input.id,
      ids: matched.map((event) => event.id),
      events: matched,
      at: input.at,
      home: input.home,
    })),
  )
  return {
    queued: appended,
    suppressed: candidates.length - matched.length,
    kind: pattern ?? null,
  }
}

/**
 * Whether a desk answer lifts a blocked workstream.
 *
 * A gate card asks resume/defer, so `defer` keeps the hold. A card raised beside a blocked
 * report asks for a fact (a credential, a window, a name), and that answer -- not the word
 * resume -- is what the replay needs. A completed retirement is handled before this point.
 */
export const resumesHold = (input: {
  readonly phase: string
  readonly kind: string
  readonly choice?: string | undefined
}): boolean =>
  input.phase === "blocked" &&
  input.kind === "desk" &&
  input.choice !== undefined &&
  input.choice !== "defer"

/**
 * Whether an event id falls under an ignore pattern (`linear:issue:*`), or matches it exactly.
 *
 * One trailing `*` is the whole language: a pattern that cannot be reasoned about by eye is a
 * mute with extra steps, and the failure mode of a mute is a lost ticket nobody can see.
 */
export const ignoredKind = (pattern: string, id: string): boolean => {
  const trimmed = pattern.trim()
  return trimmed.endsWith("*") ? id.startsWith(trimmed.slice(0, -1)) : id === trimmed
}

/**
 * Whether the workstream's ignore pattern suppresses this event id.
 *
 * One predicate for every place an event can enter a pass: the open-set queue, the reopen
 * that re-arms open issues, the dispatcher's pending set, and a manual `run`. An ignore that
 * only filtered at queue time let an event queued before it run anyway — the record said
 * 'suppresses linear:issue:*' and a Linear event ran, which is the defect it was meant to fix.
 */
/**
 * Every pattern a workstream carries: one `kind`, or a list of `kinds`.
 *
 * A list is what lets a hold be scoped to an event set — nine events waiting on a human, eighteen
 * ordinary passes still runnable — instead of parking the whole stream behind one prompt.
 */
export const ignorePatterns = (record: {
  readonly ignore?:
    | { readonly kind?: string | undefined; readonly kinds?: ReadonlyArray<string> | undefined }
    | undefined
}): ReadonlyArray<string> =>
  record.ignore === undefined
    ? []
    : [
        ...(record.ignore.kind === undefined ? [] : [record.ignore.kind]),
        ...(record.ignore.kinds ?? []),
      ]

export const ignoredBy = (record: Parameters<typeof ignorePatterns>[0], eventId: string): boolean =>
  ignorePatterns(record).some((pattern) => ignoredKind(pattern, eventId))

/**
 * Retire pending issue events the project no longer lists as open.
 *
 * The queue offered AUT-233 and AUT-205 for passes long after Linear had closed them: nothing
 * compared a pending event against the issue's current state, so a closed ticket kept its slot.
 * A successful read is required to act — a failed or partial read is not evidence of closure.
 */
export const retireClosedIssues = async (input: {
  readonly record: { readonly id: string }
  readonly open: ReadonlyArray<{ readonly id: string }>
  readonly pending: ReadonlyArray<{ readonly id: string; readonly kind: string }>
  readonly at: string
  readonly home?: string | undefined
}): Promise<ReadonlyArray<string>> => {
  const openIds = new Set(input.open.map((issue) => "linear:issue:" + issue.id))
  const closed = input.pending
    .filter((event) => event.kind === "issue" && event.id.startsWith("linear:issue:"))
    .filter((event) => !openIds.has(event.id))
  if (closed.length === 0) return []
  await consumeEvents({
    id: input.record.id,
    ids: closed.map((event) => event.id),
    retire: { at: input.at },
    home: input.home,
  })
  return closed.map((event) => event.id)
}

export const linearEvents = (input: {
  readonly record: Workstream
  readonly allOpen?: boolean | undefined
  readonly runLinear?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): ReadonlyArray<WatchEvent> => {
  const open = openProjectIssues(input)
  if (open === undefined) return []
  const since = Date.parse(input.record.cursors.linear || "1970-01-01T00:00:00.000Z")
  const pattern = input.record.ignore?.kind
  return open
    .filter(
      (issue) =>
        (input.allOpen === true || Date.parse(issue.updatedAt) > since) &&
        !linearIssueHeld(issue) &&
        (pattern === undefined || !ignoredKind(pattern, "linear:issue:" + issue.id)),
    )
    .sort(
      (left, right) =>
        linearPriorityRank(left) - linearPriorityRank(right) ||
        Date.parse(left.updatedAt) - Date.parse(right.updatedAt),
    )
    .map(issueEvent)
}

/** A pending event that spends a pass. A passed check, a merged PR, and a desk answer do not. */
const isWork = (event: WatchEvent): boolean =>
  event.kind === "task" ||
  event.kind === "issue" ||
  event.kind === "review" ||
  event.kind === "comment" ||
  event.kind === "report" ||
  event.kind === "check-failed" ||
  event.kind === "merge-conflict" ||
  event.kind === "parent"

/**
 * A done workstream that receives new PR work is not done: a conflict or a moved parent base is
 * new work, and consuming it without a pass loses it silently. Reopen only those two event kinds;
 * a review/comment on a retired PR stays a desk decision rather than an automatic restart.
 */
export const reopenFor = (
  record: Workstream,
  event: WatchEvent,
  hasOpenDesk = false,
): Workstream | undefined => {
  if (record.phase === "done" && (event.kind === "merge-conflict" || event.kind === "parent"))
    return { ...record, phase: "build", updatedAt: event.at }
  if (
    record.phase === "blocked" &&
    !hasOpenDesk &&
    (event.kind === "review" || event.kind === "comment")
  )
    return { ...record, phase: "build", updatedAt: event.at }
  return undefined
}

export interface WakeDecision {
  readonly wake: boolean
  readonly reason: string
}

/** The one decision that prevents loops and lost comments. */
export const shouldWake = (input: {
  readonly record: Workstream
  readonly event: WatchEvent
  readonly consumed: ReadonlyArray<string>
  readonly passesUsed: number
}): WakeDecision => {
  if (input.record.phase === "blocked") return { wake: false, reason: "blocked-on-desk" }
  if (input.record.phase === "done") return { wake: false, reason: "done" }
  if (input.consumed.includes(input.event.id)) return { wake: false, reason: "already-consumed" }
  if (input.event.actor?.endsWith("[bot]") === true) return { wake: false, reason: "self-authored" }
  // CI is a landing gate. A check describes a head; it does not start build work.
  if (input.event.kind === "check") return { wake: false, reason: "ci-landing-gate" }
  // Pass count is a safety ceiling, not a stop signal. `progressOfPasses` is what distinguishes
  // a productive branch from a stall; a queued event must never wait for a human to lift a
  // budget button.
  return { wake: true, reason: "event" }
}

const CommitPayload = Schema.Struct({ sha: Schema.String })
const CheckPayload = Schema.Struct({
  state: Schema.String,
  headRefOid: Schema.optional(Schema.String),
  failed: Schema.optional(Schema.Array(Schema.String)),
  failedChecks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        detailsUrl: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
})

/** Pull the failing lines once, in the daemon, instead of letting the worker do gh archaeology. */
const failedLogLines = (input: {
  readonly checks: ReadonlyArray<{
    readonly name: string
    readonly detailsUrl?: string | null | undefined
  }>
  readonly repo: string
  readonly runGh?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): string => {
  const gh = input.runGh ?? ((args) => run({ command: process.env.GH_BIN ?? "gh", args }))
  const runs = [
    ...new Set(
      input.checks.flatMap((check) => {
        const match = /\/runs\/(\d+)/u.exec(check.detailsUrl ?? "")
        return match?.[1] === undefined ? [] : [match[1]]
      }),
    ),
  ]
  const chunks: Array<string> = []
  for (const runId of runs) {
    const answer = gh(["run", "view", runId, "--log-failed", "--repo", input.repo])
    if (!Result.isSuccess(answer)) continue
    const lines = answer.success.split("\n").filter((line) => line.trim() !== "")
    chunks.push(lines.slice(-120).join("\n"))
  }
  return chunks.join("\n\n").slice(-6000)
}

/** A commit already in the worktree's history is not new work for this workstream. */
const ownCommit = (input: {
  readonly event: WatchEvent
  readonly record: Workstream
  readonly runGit?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): boolean => {
  if (input.event.kind !== "commit") return false
  const decoded = Schema.decodeUnknownResult(CommitPayload)(input.event.payload)
  if (Result.isFailure(decoded)) return false
  const git =
    input.runGit ?? ((args) => run({ command: "git", args: ["-C", input.record.path, ...args] }))
  return Result.isSuccess(git(["merge-base", "--is-ancestor", decoded.success.sha, "HEAD"]))
}

/** A passed check at the current checkpoint cannot change code, so it is not a pass. */
const ownPassedCheck = (input: {
  readonly event: WatchEvent
  readonly record: Workstream
}): boolean => {
  if (input.event.kind !== "check") return false
  const decoded = Schema.decodeUnknownResult(CheckPayload)(input.event.payload)
  if (Result.isFailure(decoded) || decoded.success.state !== "passed") return false
  // Older logs dropped headSha; the event id and payload still carry the head. The checkpoint
  // is the durable head this kernel wrote, so either match retires the check.
  const head = input.event.headSha ?? decoded.success.headRefOid
  return head === input.record.head || head === input.record.checkpoint.sha
}

export interface WatchOutcome {
  readonly appended: ReadonlyArray<string>
  readonly passes: ReadonlyArray<PassOutcome>
}

/**
 * Poll both sources once, append unseen events, and start one pass per waking event.
 *
 * @param input - the workstream, worker command, timestamp, and optional source overrides.
 * @returns the appended event ids and the pass outcomes.
 */
/** The head a check event is about: the payload names it `headSha` or `headRefOid`. */
const headOfEvent = (event: {
  readonly payload?: unknown
  readonly headSha?: string | undefined
}): string | undefined => {
  const payload = event.payload as
    | { readonly headSha?: unknown; readonly headRefOid?: unknown }
    | undefined
  const value = payload?.headSha ?? payload?.headRefOid ?? event.headSha
  return typeof value === "string" ? value : undefined
}

export const watchOnce = async (input: {
  readonly id: string
  readonly worker?: string | undefined
  readonly at: string
  readonly home?: string | undefined
  readonly events?: ReadonlyArray<WatchEvent>
  /**
   * Whether this poll may start a pass directly. The daemon polls with `false` and lets the
   * fleet dispatcher choose across workstreams; a CLI watch and the dispatcher pass `true`.
   */
  readonly startPass?: boolean | undefined
  /** Skip the source pollers; used when the caller already supplied `events`. */
  readonly poll?: boolean | undefined
  readonly runGh?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
  readonly runGit?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
  readonly runLinear?: ((args: ReadonlyArray<string>) => Result.Result<string, string>) | undefined
}): Promise<WatchOutcome> => {
  const found = await readWorkstream({ id: input.id, home: input.home })
  if (found === undefined) return { appended: [], passes: [] }
  let record = found
  let readExisting = await readEvents({ id: input.id, home: input.home })
  // A pending task is the work this pass runs. Queueing the project's open issues beside it
  // would start a second pass on the same turn and split the effort; the open set waits until
  // the task is consumed, then the next boundary queues it.
  const pendingTask = readExisting.some(
    (event) => event.status === "pending" && event.kind === "task",
  )
  // Read the project once: the open set is both the work to queue and the evidence that the
  // project is finished. `undefined` means the list could not be read, which is not "done".
  const open =
    pendingTask || input.poll === false
      ? undefined
      : openProjectIssues({ record, runLinear: input.runLinear })
  const queueable =
    open?.filter(
      (issue) => !linearIssueHeld(issue) && !ignoredBy(record, "linear:issue:" + issue.id),
    ) ?? undefined
  // `watchOnce` must re-arm its own open set too, not rely on the daemon's extra tick: a CLI
  // watch once has no tick. A consumed id whose issue is still open is pending again here.
  if (queueable !== undefined) {
    const openEvents = queueable.map(issueEvent)
    await reopenEvents({
      id: input.id,
      ids: openEvents.map((event) => event.id),
      events: openEvents,
      at: input.at,
      home: input.home,
    })
    readExisting = await readEvents({ id: input.id, home: input.home })
  }
  const polled =
    input.poll === false
      ? []
      : [
          ...githubEvents({ record, runGh: input.runGh, at: input.at }),
          ...baseEvents({ record, runGit: input.runGit }),
          ...(pendingTask || queueable === undefined ? [] : queueable.map(issueEvent)),
          ...(await reportEvents({ record })),
          ...(await deskEvents({ record, home: input.home })),
        ]
  // A claim is a promise about an event that may already be gone: a retire can land between the
  // dispatcher's choice and the pass's start, and the pass then runs work a human declared
  // unnecessary and leaves a receipt whose event is not in the queue. Re-check the claim against
  // the live log; a claim with nothing left to run is reported rather than spent.
  const claim =
    input.events === undefined
      ? undefined
      : input.events.filter((event) =>
          readExisting.some((row) => row.id === event.id && row.status === "pending"),
        )
  if (input.events !== undefined && claim !== undefined && claim.length === 0) {
    console.log(
      "factory: " +
        input.id +
        " claim dropped — " +
        input.events.map((event) => event.id).join(", ") +
        " is no longer pending (retired or consumed before the pass started)",
    )
    return { appended: [], passes: [] }
  }
  const candidates = claim ?? polled
  const staleDesk = readExisting
    .filter(
      (event) =>
        event.status === "pending" &&
        event.kind === "desk" &&
        Date.parse(event.at) <= Date.parse(record.updatedAt),
    )
    .map((event) => event.id)
  const own = readExisting
    .filter(
      (event) => event.status === "pending" && ownCommit({ event, record, runGit: input.runGit }),
    )
    .map((event) => event.id)
  // A check-failed task belongs to one head. Once the head moves, the old task is resolved
  // rather than allowed to wake a pass against a tree that no longer exists.
  const staleChecks = readExisting
    .filter((event) => {
      if (event.status !== "pending" || event.kind !== "check-failed") return false
      const payload = event.payload
      if (typeof payload !== "object" || payload === null) return false
      return (payload as { readonly headSha?: unknown }).headSha !== record.head
    })
    .map((event) => event.id)
  const retired = [...own, ...staleDesk, ...staleChecks]
  if (retired.length > 0) await consumeEvents({ id: input.id, ids: retired, home: input.home })
  const existing =
    retired.length === 0 ? readExisting : await readEvents({ id: input.id, home: input.home })
  const known = new Map(existing.map((event) => [event.id, event]))
  const queued = new Map(candidates.map((event) => [event.id, event]))
  for (const event of existing) {
    if (event.status !== "pending" || queued.has(event.id)) continue
    queued.set(event.id, { id: event.id, kind: event.kind, at: event.at, payload: event.payload })
  }
  const consumed = existing.filter((event) => event.status === "consumed").map((event) => event.id)
  // A project that has run to Done is finished: the open set is empty and nothing in the queue
  // would spend a pass. Without this the boundary would poll an empty open set forever and the
  // pass ceiling would be the only stop. Only a successful empty read counts, and a pending task
  // in the queue is work, so a running pass is never retired out from under itself. A blocked or
  // landing workstream is not retired: a desk answer and an unlanded PR are still owed.
  if (
    open !== undefined &&
    record.phase !== "done" &&
    record.phase !== "blocked" &&
    record.phase !== "land"
  ) {
    const work = [...queued.values()].some(isWork)
    if (open.length === 0 && !work) {
      record = { ...record, phase: "done", updatedAt: input.at }
      await writeWorkstream({ record, home: input.home })
    }
  }
  const used = await passesUsed({ id: input.id, home: input.home })
  // A blocked workstream with no open desk is held by a decision nobody can answer. New review
  // work must not sit behind that stale hold; a real open desk still blocks the event.
  const hasOpenDesk = (await listDesk({ home: input.home })).some(
    (item) => item.workstream === record.id,
  )
  const progress = (await activityOf({ record, home: input.home, now: Date.parse(input.at) }))
    .progress
  if (record.phase !== "done" && progress.stalled && progress.signature !== null) {
    // A stall is a question worth recording, but not a gate on the queue. The card says what
    // changed and what did not; silence keeps the event moving.
    const key = progress.signature.replace(/[^a-zA-Z0-9]/gu, "").slice(0, 16)
    const progressId = "desk-" + input.id + "-stalled-" + key
    if ((await readDesk({ id: progressId, home: input.home })) === undefined) {
      await raiseDesk({
        home: input.home,
        item: {
          id: progressId,
          workstream: input.id,
          kind: "decision",
          title: "No measurable progress after " + progress.consecutive + " passes",
          body: "These passes ended at the same head, gate, and ticket set. The queue is still moving; this is not a budget prompt. Answer done to retire the workstream, or continue to acknowledge the stall.",
          choices: ["continue", "done"],
          route: "live",
          at: input.at,
        },
      })
    }
  }
  const appended: Array<string> = []
  const passes: Array<PassOutcome> = []
  let started = false
  const priority = (kind: string): number => (kind === "review" ? 0 : kind === "comment" ? 1 : 2)
  const issueRank = (event: WatchEvent): number => {
    if (event.kind !== "issue") return 0
    const payload = event.payload as { readonly priority?: unknown } | undefined
    const value = payload?.priority
    return typeof value === "number" ? linearPriorityRank({ priority: value }) : 5
  }
  // The dispatcher's choice is the pass's event, not a suggestion. Without this filter the
  // loop re-ranked every pending row (review, comment, issue priority, then at) and ran a
  // different event from the one the daemon logged and the fleet scheduler picked — log,
  // receipt and `pending` named three different tickets for the same pass.
  const chosen = claim === undefined ? undefined : new Set(claim.map((event) => event.id))
  for (const event of [...queued.values()]
    .filter((event) => chosen === undefined || chosen.has(event.id))
    .sort(
      (left, right) =>
        priority(left.kind) - priority(right.kind) ||
        issueRank(left) - issueRank(right) ||
        Date.parse(left.at) - Date.parse(right.at),
    )) {
    const previous = known.get(event.id)
    // A consumed check at the head the record already shipped is still red: the row is one per
    // signature, so re-arming it is the only way the work returns. Everything else consumed stays
    // consumed — that is what a retirement means.
    // The polled event is `check`; the work it derives is the `check-failed:<head>` task. Both
    // shapes count here, or a consumed `check` returns early and the task is never derived.
    const redAtShippedHead =
      (event.kind === "check" || event.kind === "check-failed") &&
      headOfEvent(event) === record.head
    if (previous?.status === "consumed" && !redAtShippedHead) continue
    // A parent/conflict event whose base is already an ancestor of HEAD is satisfied by the
    // tree. It is not work; consume it without spending a pass, and record the moved base.
    if (event.kind === "parent" || event.kind === "merge-conflict") {
      const payload = event.payload as { readonly baseRefOid?: unknown } | undefined
      const base = typeof payload?.baseRefOid === "string" ? payload.baseRefOid : undefined
      const git =
        input.runGit ?? ((args) => run({ command: "git", args: ["-C", record.path, ...args] }))
      if (
        base !== undefined &&
        Result.isSuccess(git(["merge-base", "--is-ancestor", base, "HEAD"]))
      ) {
        if (event.kind === "parent") {
          record = { ...record, baseSha: base, updatedAt: input.at }
          await writeWorkstream({ record, home: input.home })
        }
        if (previous === undefined)
          await appendEvent({
            id: input.id,
            home: input.home,
            event: { ...event, status: "consumed" },
          })
        else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
        appended.push(event.id)
        continue
      }
    }
    // A build pass forwards through tickets, and CI on work still in flight is noise. But a red
    // check at the head the record already shipped is not noise: it is the only signal that the
    // last pass left the branch broken. Consuming it in build left permissions with eight failing
    // checks, an empty queue and nobody told — the expensive version of the wrong answer.
    const shippedRed = event.kind === "check-failed" && headOfEvent(event) === record.head
    if (record.phase === "build" && event.kind === "check-failed" && !shippedRed) {
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }
    // A conflict event is tied to the parent head it was computed at. Once it has been
    // attempted and that parent has not moved, another pass would only re-prove ancestry.
    if (
      record.phase === "build" &&
      event.kind === "merge-conflict" &&
      previous?.status === "pending"
    ) {
      const payload = event.payload as { readonly baseRefOid?: unknown } | undefined
      if (typeof payload?.baseRefOid === "string" && payload.baseRefOid === record.baseSha) {
        await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
        appended.push(event.id)
        continue
      }
    }
    if (record.phase === "build" && event.kind === "check") {
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }
    if (ownPassedCheck({ event, record })) {
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }
    const answer = Schema.decodeUnknownResult(
      Schema.Struct({ choice: Schema.optional(Schema.String) }),
    )(event.payload)
    const choice = Result.isSuccess(answer) ? answer.success.choice : undefined

    // Merge and the explicit done answer retire without spending a pass. Both are
    // lifecycle events, not work: the branch is already landed or the human said stop.
    if (event.kind === "merged" || (event.kind === "desk" && choice === "done")) {
      if (record.phase !== "done") {
        record = { ...record, phase: "done", updatedAt: event.at }
        await writeWorkstream({ record, home: input.home })
      }
      // A merged PR closes the ready-to-merge question too. Leaving it pending would
      // tell the operator to merge a PR the factory has already retired.
      for (const item of await listDesk({ home: input.home })) {
        if (item.workstream !== record.id || !item.choices.includes("done")) continue
        await answerDesk({
          home: input.home,
          answer: { item: item.id, choice: "done", by: "factory", at: event.at },
        })
      }
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }

    if (event.kind === "check") {
      const check = Schema.decodeUnknownResult(CheckPayload)(event.payload)
      const failed = Result.isSuccess(check) && check.success.state === "failed"
      const head = Result.isSuccess(check) ? (check.success.headRefOid ?? event.headSha) : undefined
      if (failed && head === record.head) {
        const taskId = "check-failed:" + head
        const task: Event = {
          id: taskId,
          kind: "check-failed",
          at: event.at,
          payload: {
            headSha: head,
            failed: check.success.failed ?? [],
            task:
              "CI is red at " +
              head +
              " for: " +
              (check.success.failed ?? []).join(", ") +
              ". Fix these jobs from the local gates, commit, push, and stop. Do not wait for CI and do not run gh.",
          },
          status: "pending",
          actor: "github",
        }
        const fresh = await readEvents({ id: input.id, home: input.home }).catch(() => [])
        const jobs = check.success.failed ?? []
        const coveredByTask = fresh.some((candidate) => {
          if (candidate.status !== "pending" || candidate.kind !== "task") return false
          if (candidate.headSha === head) return true
          if ((candidate.payload as { readonly headSha?: unknown } | null)?.headSha === head)
            return true
          const text = JSON.stringify(candidate.payload).toLowerCase()
          return jobs.some((job) => text.includes(job.toLowerCase()))
        })
        if (coveredByTask) {
          if (previous === undefined)
            await appendEvent({
              id: input.id,
              home: input.home,
              event: { ...event, status: "consumed" },
            })
          else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
          appended.push(event.id)
          continue
        }
        const knownTask = known.has(taskId)
        if (!knownTask) {
          await appendEvent({ id: input.id, home: input.home, event: task })
          appended.push(taskId)
        }
        if (previous === undefined)
          await appendEvent({
            id: input.id,
            home: input.home,
            event: { ...event, status: "consumed" },
          })
        else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
        appended.push(event.id)
        if (!knownTask && input.startPass !== false) {
          const pass = await runPass({
            id: input.id,
            worker: input.worker,
            at: input.at,
            home: input.home,
            eventIds: [taskId],
          })
          passes.push(pass)
        }
        continue
      }
      // Passing checks, and failures at an old head, stay advisory for landing.
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }
    if (resumesHold({ phase: record.phase, kind: event.kind, choice })) {
      record = { ...record, phase: "build", updatedAt: event.at }
      await writeWorkstream({ record, home: input.home })
    }
    const passesSoFar = used + passes.length
    if (event.kind === "desk" && choice === "increase-budget") {
      record = {
        ...record,
        budgets: {
          ...record.budgets,
          passesPerPhase: Math.max(record.budgets.passesPerPhase + 1, passesSoFar + 1),
        },
        updatedAt: event.at,
      }
      await writeWorkstream({ record, home: input.home })
      // The budget answer is administrative: consume it, then let the pending work event
      // run on the next poll. It must not spend the new pass on the desk answer itself.
      if (previous === undefined)
        await appendEvent({
          id: input.id,
          home: input.home,
          event: { ...event, status: "consumed" },
        })
      else await consumeEvents({ id: input.id, ids: [event.id], home: input.home })
      appended.push(event.id)
      continue
    }
    const reopened = reopenFor(record, event, hasOpenDesk)
    if (reopened !== undefined) {
      record = reopened
      await writeWorkstream({ record, home: input.home })
    }
    const decision = shouldWake({
      record,
      event,
      consumed,
      passesUsed: passesSoFar,
    })
    if (previous === undefined) {
      await appendEvent({
        id: input.id,
        home: input.home,
        event: {
          ...event,
          headSha: event.headSha ?? (event.kind === "task" ? record.head : undefined),
          status: "pending",
        },
      })
      appended.push(event.id)
    }
    // Append every candidate in this poll, but start at most one pass. The remaining events
    // are pending for the next poll, with that poll's own timestamp.
    if (input.startPass === false || !decision.wake || started) continue
    started = true
    const pass = await runPass({
      id: input.id,
      worker: input.worker,
      at: input.at,
      home: input.home,
      eventIds: [event.id],
    })
    passes.push(pass)
    if (pass.ok) {
      const current = await readWorkstream({ id: input.id, home: input.home })
      if (current !== undefined) {
        // A review or comment has a time watermark. A conflict or check is a state
        // keyed by its own event id; advancing the shared cursor past it would skip a
        // comment that arrived before the check finished.
        const key = event.id.startsWith("linear:")
          ? "linear"
          : event.id.startsWith("base:") || event.kind === "review" || event.kind === "comment"
            ? "github"
            : null
        const parent =
          event.kind === "parent"
            ? Schema.decodeUnknownResult(Schema.Struct({ baseRefOid: Schema.String }))(
                event.payload,
              )
            : undefined
        let next = { ...current, updatedAt: input.at }
        if (key !== null) next = { ...next, cursors: { ...current.cursors, [key]: event.at } }
        if (parent !== undefined && Result.isSuccess(parent))
          next = { ...next, baseSha: parent.success.baseRefOid }
        if (key !== null || (parent !== undefined && Result.isSuccess(parent)))
          await writeWorkstream({ record: next, home: input.home })
      }
    }
  }
  return { appended, passes }
}
