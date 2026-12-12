import { existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, basename, join } from "node:path"
import { readEvents, type Event } from "./events.ts"

/**
 * The staged paths that carry a conflict marker.
 *
 * A sweeper shipped `<<<<<<< HEAD` into a test file once, and the false red CI that followed cost a
 * night of chasing an inherited failure. A conflicted tree is a blocked tree: neither a pass nor a
 * sweep may commit one, and the refusal names the paths so whoever is mid-merge can finish it.
 */
export const stagedConflict = (path: string): ReadonlyArray<string> => {
  // An unfinished merge is not a staged diff: the index holds conflict stages, and `git diff
  // --cached` shows nothing for an unmerged path. That was the guard's blind spot — it fired on
  // a resolved-with-markers file and stayed silent on the far likelier case, a merge mid-conflict.
  // `ls-files -u` prints `<mode> <sha> <stage>\t<path>`; there is no `--name-only` for it.
  const unmerged = spawnSync("git", ["-C", path, "ls-files", "-u"], { encoding: "utf8" })
  const unmergedPaths = [
    ...new Set(
      (unmerged.stdout ?? "")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.slice(line.indexOf("\t") + 1))
        .filter(Boolean),
    ),
  ]
  if (unmergedPaths.length > 0) return unmergedPaths
  const diff = spawnSync("git", ["-C", path, "diff", "--cached", "-U0"], { encoding: "utf8" })
  if (diff.status !== 0) return []
  const files: Array<string> = []
  let current: string | undefined
  for (const line of (diff.stdout ?? "").split("\n")) {
    const header = /^diff --git a\/(.+) b\/(.+)$/u.exec(line)
    if (header !== null) {
      current = header[2]
      continue
    }
    // A diff line is one status character and then the content; the marker is the content.
    const content = line.slice(1)
    if (/^(?:<{7}|={7}|>{7})/u.test(content) && current !== undefined && !files.includes(current))
      files.push(current)
  }
  return files
}

/** The paths a `git status --porcelain` line list changed. */
export const changedPaths = (status: string): ReadonlyArray<string> =>
  status
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).trim())

/**
 * The test files a pass shipped, by path.
 *
 * A pass that ships a test it never ran and a pass that ships a green test both end 'done', and
 * the receipt could not tell them apart. This is not a claim that anything ran: it is the list of
 * files whose claim the chief still has to check.
 */
export const testFilesOf = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter(
    (path) =>
      /(?:^|\/)(?:test|tests|__tests__)\//u.test(path) ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path),
  )

/** Linear escapes underscores in prose; git paths do not. Match the same string. */
export const normalizeContractText = (text: string): string =>
  text.replaceAll("\\\\_", "_").replaceAll("\\_", "_")

const textOf = (payload: unknown): string => {
  if (typeof payload !== "object" || payload === null) return ""
  const value = payload as {
    readonly identifier?: unknown
    readonly title?: unknown
    readonly description?: unknown
    readonly task?: unknown
  }
  return normalizeContractText(
    [value.identifier, value.title, value.description, value.task]
      .filter((part): part is string => typeof part === "string")
      .join("\n"),
  )
}

const PATH_PREFIXES = [
  "packages",
  "services",
  "scripts",
  "docs",
  "tools",
  "apps",
  "examples",
  "infra",
  ".github",
]
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".css", ".json", ".md"])

/** Expand a human contract's `{a,b}` shorthand into concrete paths. */
const expandBraces = (path: string): ReadonlyArray<string> => {
  const match = /^(.*?)\{([^{}]+)\}(.*)$/u.exec(path)
  if (match === null) return [path]
  const [, prefix, choices, suffix] = match
  return (choices ?? "")
    .split(",")
    .flatMap((choice) => expandBraces((prefix ?? "") + choice.trim() + (suffix ?? "")))
}

/** Extract the repo paths a pending contract names, including brace shorthand. */
const contractPaths = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (const prefix of PATH_PREFIXES) {
    const pattern = new RegExp(
      "(?:^|[\\s`\"'(])(" + prefix.replace(".", "\\.") + "\\/[^\\s`\"'()]+)",
      "gu",
    )
    for (const match of text.matchAll(pattern)) {
      const raw = (match[1] ?? "").replace(/[.,;:]+$/u, "")
      if (raw !== "") found.push(...expandBraces(raw))
    }
  }
  return [...new Set(found)]
}

/**
 * Stage the selection without passing pathspecs to `git add`.
 *
 * A contract can name a path that has since moved or vanished. `git add -- <that path>` fails
 * before `--ignore-errors` can help, which froze sweeps across workstreams. Stage the tree once,
 * then unstage the scratch entries the filter rejected.
 */
export const stageShipPaths = (input: {
  readonly path: string
  readonly scratch: ReadonlyArray<string>
}): { readonly status: number; readonly stderr: string } => {
  const added = spawnSync("git", ["-C", input.path, "add", "-A"], { encoding: "utf8" })
  if (added.status !== 0) return { status: added.status ?? 1, stderr: (added.stderr ?? "").trim() }
  if (input.scratch.length > 0) {
    const reset = spawnSync("git", ["-C", input.path, "reset", "--", ...input.scratch], {
      encoding: "utf8",
    })
    if (reset.status !== 0)
      return { status: reset.status ?? 1, stderr: (reset.stderr ?? "").trim() }
  }
  return { status: 0, stderr: "" }
}

const isSourcePath = (path: string): boolean =>
  SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf("."))) &&
  !basename(path).startsWith("__") &&
  !basename(path).startsWith(".")

const isTestPath = (path: string): boolean =>
  /(^|\/)(test|tests|__tests__)\//u.test(path) ||
  /\.(test|spec|pbt|tear)\.(ts|tsx|js|jsx|mjs|cjs)$/u.test(path)

const isTestSibling = (
  path: string,
  named: ReadonlySet<string>,
  trackedStems: ReadonlySet<string>,
): boolean => {
  const name = basename(path)
  const inTestDirectory = path.includes("/test/") || path.includes("/tests/")
  const testStem = name.replace(/\.(?:test|spec)\.[^.]+$/u, "")
  if (inTestDirectory && trackedStems.has(testStem)) return true
  for (const candidate of named) {
    const stem = basename(candidate).replace(/\.[^.]+$/u, "")
    if (dirname(candidate) === dirname(path)) {
      if (name === stem + ".test.ts" || name === stem + ".test.tsx" || name === stem + ".test.js")
        return true
      if (name === stem + ".spec.ts" || name === stem + ".spec.tsx" || name === stem + ".spec.js")
        return true
      if (path.startsWith(dirname(candidate) + "/__tests__/")) return true
    }
    // A package's tests live in `test/`, not beside `src/factory/limit.ts`; a test whose stem
    // names a contract file is the same ticket even when the directory differs.
    if (
      inTestDirectory &&
      (name === stem + ".test.ts" || name === stem + ".test.tsx" || name === stem + ".test.js")
    )
      return true
  }
  return false
}

/**
 * The ticket a commit may be attributed to: an identifier, and nothing else.
 *
 * A chat task's first line is a prompt, not a subject. What counts, in order: the issue event's
 * own identifier; the one identifier a task's text names; the provenance ref when it is
 * identifier-shaped. A task that names two tickets has no subject to give, and says so by
 * returning undefined — the workstream fallback is honest about that.
 */
const labelOf = (event: Event): string | undefined => {
  const payload = event.payload
  if (typeof payload !== "object" || payload === null) return undefined
  const value = payload as { readonly identifier?: unknown; readonly task?: unknown }
  if (typeof value.identifier === "string" && value.identifier !== "") return value.identifier
  if (typeof value.task === "string") {
    const named = [...new Set(value.task.match(/\b[A-Z][A-Z0-9]*-[0-9]+\b/gu) ?? [])]
    if (named.length === 1) return named[0]
  }
  const ref = event.provenance?.ref
  return typeof ref === "string" && /^[A-Z][A-Z0-9]*-[0-9]+$/u.test(ref) ? ref : undefined
}

/**
 * Dirty paths no earlier pass explains.
 *
 * A pass starts on a clean tree or on the previous pass's own leftovers; anything else is a
 * human's uncommitted work, and shipping it under this pass's subject has already put a planted
 * comment into a ticket's history once.
 */
/**
 * The refusal a dirty tree earns, naming the pass that left it.
 *
 * 'uncommitted paths no pass explains: 3' sends a human hunting. 'left by pass 4 (status:
 * running, started 13:47)' tells them whether to wait for the reaper or commit the paths — the
 * difference between a crashed pass's mess and a human's mid-edit is invisible in the paths alone.
 */
export const dirtyRefusal = (input: {
  readonly unexplained: ReadonlyArray<string>
  readonly prior:
    | { readonly pass: number; readonly status: string; readonly at: string }
    | undefined
}): string => {
  const count = input.unexplained.length
  const paths = input.unexplained.join(", ")
  // "left by pass N" is only true when N could have left them: running or failed. A completed
  // pass whose receipt names none of these paths is a receipt that does not explain them, and
  // saying otherwise sends the reader to a file that will not contain the path.
  const origin =
    input.prior === undefined
      ? "no receipt explains them"
      : input.prior.status === "running" || input.prior.status === "failed"
        ? "left by pass " +
          input.prior.pass +
          " (status: " +
          input.prior.status +
          ", started " +
          input.prior.at +
          ")"
        : "no receipt explains them; the latest completed pass is " +
          input.prior.pass +
          " (status: " +
          input.prior.status +
          ", " +
          input.prior.at +
          ")"
  return (
    "DirtyWorktree: " +
    count +
    " uncommitted " +
    (count === 1 ? "path" : "paths") +
    " — " +
    origin +
    ": " +
    paths +
    " (commit them, or set FACTORY_ALLOW_DIRTY=1 to ship them with this pass)"
  )
}

/**
 * Unexplained dirt, excluding workspace machinery.
 *
 * The ship classifier refuses to commit these paths, and `strictDirty` refused the NEXT pass
 * because they were dirty — so a pass that wrote its own continuity note into the worktree
 * wedged its own stream until a human deleted the file. A path the factory itself creates cannot
 * be unexplained work.
 */
export const unexplainedPaths = (
  dirty: ReadonlyArray<string>,
  explained: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const known = new Set(explained)
  return dirty.filter((path) => !known.has(path) && !isWorkspacePath(path))
}

/**
 * A commit subject derived from the files that actually changed.
 *
 * The pass's first event is not the owner of a dirty tree: a failed pass can leave files that a
 * later pass ships beside its own. Match each changed path against the pending events' contract
 * text; one match names the ticket, several name a mixed sweep, and no match says the workstream
 * rather than inventing a ticket.
 */
/**
 * Where a commit subject came from, and the tickets it could name.
 *
 * The subject names the pass's own event when that event carries an identifier. When it does
 * not — a chat task is the common case — the old code fell through to path matching across the
 * whole log and could name a *different* ticket whose contract text mentioned the same file.
 * That is how AUT-287 ended up on two passes working AUT-291 and AUT-295. The provenance is
 * returned so the receipt can carry it: a hub that trusts subjects needs to know which kind it
 * is reading.
 */
export interface SubjectDetail {
  readonly subject: string
  readonly source: "own-event" | "path-match" | "fallback"
  /** Identifiers on the events this pass consumed. */
  readonly eventTickets: ReadonlyArray<string>
  /** The ticket the subject names, when it names one. */
  readonly subjectTicket: string | undefined
}

export const subjectForDetailed = async (input: {
  readonly id: string
  readonly changed: ReadonlyArray<string>
  readonly pass: number
  /** The events this pass consumed; their identifiers outrank anything inferred from paths. */
  readonly events?: ReadonlyArray<string> | undefined
  readonly home?: string | undefined
}): Promise<SubjectDetail> => {
  const events = await readEvents({ id: input.id, home: input.home })
  const own = (input.events ?? []).flatMap((eventId) => {
    const event = events.find((candidate) => candidate.id === eventId)
    if (event === undefined) return []
    const label = labelOf(event)
    return label === undefined ? [] : [label]
  })
  if (own.length > 0)
    return { subject: own[0]!, source: "own-event", eventTickets: own, subjectTicket: own[0]! }
  // The pass ran on events that carry no ticket — a brief. Naming a ticket here would be the
  // path-match defect one level earlier: the brief is what the pass served, and the fallback says
  // so rather than borrowing a ticket from a path in the tree.
  if ((input.events ?? []).length > 0)
    return {
      subject: input.id + " worktree (pass " + input.pass + ")",
      source: "fallback",
      eventTickets: own,
      subjectTicket: undefined,
    }
  // A generated catalogue is not evidence of a ticket: path matching over it names whatever
  // contract mentions `tools/ui-catalog/…`, which is how a catalogue regeneration landed under a
  // ticket about honest status. Generated paths are excluded; a diff of only those names nothing.
  const meaningful = input.changed.filter((path) => !isGenerated(path))
  const matched = events.flatMap((event) => {
    const text = textOf(event.payload)
    const label = labelOf(event)
    if (label === undefined) return []
    return meaningful.some((path) => text.includes(path)) ? [label] : []
  })
  const labels = [...new Set(matched)]
  if (labels.length > 0)
    return {
      subject: labels[0]!,
      source: "path-match",
      eventTickets: own,
      subjectTicket: labels[0]!,
    }
  return {
    subject: input.id + " worktree (pass " + input.pass + ")",
    source: "fallback",
    eventTickets: own,
    subjectTicket: undefined,
  }
}

export const subjectForFrom = (detail: SubjectDetail): string => detail.subject

export const subjectFor = async (input: {
  readonly id: string
  readonly changed: ReadonlyArray<string>
  readonly pass: number
  readonly events?: ReadonlyArray<string> | undefined
  readonly home?: string | undefined
}): Promise<string> => (await subjectForDetailed(input)).subject

/**
 * Whether a path is workspace machinery rather than a pass's work.
 *
 * `.factory/continuity.md` reached a feature branch once, then `.factory-continuity.md` at repo
 * root reached three more — the same rule arriving under a second name. So the matcher names the
 * FAMILY at any depth, not the directory spelling: any segment that is `node_modules`, `.git` or
 * `.room`, or that starts with `.factory`. `.git`, not `.git*`, because `.gitignore` and `.github/`
 * are source; and `.factory` prefix because every file the factory drops is named that way.
 */
const isWorkspacePath = (path: string): boolean =>
  path
    .split("/")
    .some(
      (segment) =>
        segment === "node_modules" ||
        segment === ".git" ||
        segment === ".room" ||
        segment.startsWith(".factory") ||
        segment.startsWith(".room-"),
    )

/**
 * Which dirty paths the factory is allowed to commit.
 *
 * Tracked files are the branch's own history and always ship. An untracked path ships only when
 * a pending contract names it; otherwise it is scratch (`__probe.mjs`, a second README rewrite)
 * and is left for its author. The sweep must not turn experimentation into history.
 */
/**
 * Conflict markers in the tree a pass is about to build on.
 *
 * A worker that merges and commits against the contract, or a human resolving by hand, bypasses the
 * ship check entirely. The scan is the WORKTREE, not HEAD, on purpose: markers committed earlier and
 * already fixed on disk are harmless (the ship commits the fix), while markers still in the files are
 * exactly the tree that no suite can parse. Scanning HEAD would refused the very pass that repairs
 * them.
 */
export const committedConflict = (path: string): ReadonlyArray<string> => {
  const found = spawnSync(
    "git",
    ["-C", path, "grep", "-l", "-E", "^(<<<<<<<|>>>>>>>)", "--", "."],
    {
      encoding: "utf8",
    },
  )
  if (found.stdout === undefined) return []
  return [...new Set(found.stdout.split("\n").filter(Boolean))]
}

/**
 * What a merge commit can still say at ship time.
 *
 * The conflicted paths are NOT derivable here: once the pass has resolved them the index holds one
 * stage per path, and `MERGE_HEAD` names the other parent but not what collided. What survives is the
 * pair of parents and the set of paths this merge will change against its first parent. The conflict
 * list belongs in the pass's own words, which is what `FACTORY_COMMIT_BODY` is for.
 */
export const mergeFacts = (
  path: string,
):
  | { readonly into: string; readonly from: string; readonly paths: ReadonlyArray<string> }
  | undefined => {
  const head = spawnSync("git", ["-C", path, "rev-parse", "--short", "HEAD"], { encoding: "utf8" })
  const other = spawnSync("git", ["-C", path, "rev-parse", "--short", "MERGE_HEAD"], {
    encoding: "utf8",
  })
  if (head.status !== 0 || other.status !== 0) return undefined
  const staged = spawnSync("git", ["-C", path, "diff", "--cached", "--name-only"], {
    encoding: "utf8",
  })
  return {
    into: (head.stdout ?? "").trim(),
    from: (other.stdout ?? "").trim(),
    paths: (staged.stdout ?? "").split("\n").filter(Boolean),
  }
}

/**
 * Whether a merge needs a body before it may be committed.
 *
 * `MERGE_HEAD` present means a merge stopped rather than auto-committing — in practice because a
 * conflict needed a human or a pass to resolve it — and the conflicted paths are visible only to
 * whoever resolved them. Three merges in one evening were committed with an empty body and the
 * knowledge lost. A fast-forward, or a clean merge git concluded itself, has no MERGE_HEAD and is
 * never asked; a deliberate `--no-commit` clean merge is asked and can answer 'no conflicts'.
 */
export const mergeBodyRefusal = (input: {
  readonly merging: boolean
  readonly answered: string
}): string | undefined =>
  input.merging && input.answered.trim() === ""
    ? "MergeBodyRequired: this pass resolved a merge and the conflicted paths are visible only to you now — list them (and the side you kept, where it is knowable) in $FACTORY_COMMIT_BODY; write 'no conflicts' if the merge was clean"
    : undefined

/**
 * The script files whose self-test a ship may run: `scripts/*.js|mjs|cjs` and nothing else.
 *
 * Ted's rule holds back suites and CI replays, not the cheapest proof of the change a pass made.
 * A script self-test is seconds, scoped to the file just touched, and it is the only check that
 * would have caught a pass shipping a self-test whose cases could never pass.
 */
export const selfTestTargets = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => /^scripts\/[^/]+\.(?:js|mjs|cjs)$/u.test(path))

/** Whether a script declares a self-test; only a declaring file is worth executing at ship. */
export const declaresSelfTest = (source: string): boolean => /--self-test|selfTest/u.test(source)

/** Paths the factory regenerates itself: shared churn, never an ownership claim. */
const GENERATED = [
  /^tools\/ui-catalog\//u,
  /^docs\/policy-snapshots\//u,
  /^pnpm-lock\.yaml$/u,
  // Tool caches a pass regenerates: a stream rebuilding ui-catalog during a merge is exactly the
  // legitimate case a foreign-path refusal must not block.
  /\.treadle\//u,
  /\.joggle\//u,
]

/** Whether a path is a factory-generated artefact rather than authored work. */
export const isGenerated = (path: string): boolean =>
  GENERATED.some((pattern) => pattern.test(path))

/**
 * Shipped paths that another live workstream touched in its recent passes.
 *
 * A review-event pass on documentation-files began editing nine permissions-owned files; the
 * chief caught it before it landed, but the shape is a pass deciding a review finding belongs to
 * it. `unnamedPaths` records that after the fact; this refuses it and names the owner, which is
 * the sentence a person can act on. Generated catalogues are excluded because every stream
 * regenerates them and the churn is not ownership.
 */
export const foreignTouches = (input: {
  readonly paths: ReadonlyArray<string>
  readonly owned: ReadonlyArray<{ readonly id: string; readonly paths: ReadonlyArray<string> }>
  /** Paths this workstream committed since its branch point: a shared file, not a foreign one. */
  readonly authored?: ReadonlyArray<string> | undefined
  /** Named exemptions: `allowForeignPaths` on the record, or a pattern ending in `*`. */
  readonly allowed?: ReadonlyArray<string> | undefined
}): ReadonlyArray<{ readonly path: string; readonly owner: string }> => {
  const authored = new Set(input.authored ?? [])
  const allowed = (input.allowed ?? []).map((pattern) => pattern.trim())
  const permitted = (path: string): boolean =>
    allowed.some((pattern) =>
      pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern,
    )
  const found: Array<{ path: string; owner: string }> = []
  for (const path of input.paths) {
    if (GENERATED.some((pattern) => pattern.test(path))) continue
    // A path both streams have authored is shared work; the guard exists for the path this pass
    // has no claim on.
    if (authored.has(path) || permitted(path)) continue
    const owner = input.owned.find((entry) => entry.paths.includes(path))
    if (owner !== undefined) found.push({ path, owner: owner.id })
  }
  return found
}

/**
 * Paths this workstream committed since its branch point.
 *
 * job_number lives in a handler both project-creation and projects-list edit; refusing it as
 * foreign told a stream that its own file belonged to someone else. History is the ownership
 * claim the guard was missing.
 */
export const authoredPaths = (input: {
  readonly cwd: string
  readonly baseSha: string
  /** The branch this workstream was cut from; the merge-base with it is the real branch point. */
  readonly base?: string | undefined
}): ReadonlyArray<string> => {
  // `baseSha` moves as the record is adopted and re-checkpointed, so it is a lower bound, not the
  // branch point: 59 commits back when the merge-base was 1419. A file the branch authored before
  // the last adoption fell outside that range and was refused as foreign — the guard's own
  // subject. The merge-base is the control a person would grep with, so it is the range used.
  const git = (args: ReadonlyArray<string>): string => {
    const result = spawnSync("git", [...args], {
      cwd: input.cwd,
      encoding: "utf8",
      timeout: 15_000,
    })
    return result.status === 0 ? (result.stdout ?? "").trim() : ""
  }
  // The trunk, not the cut branch: a stacked branch inherits its parent's files, and refusing those
  // told project-creation that code it was cut from belonged to the sibling it was cut from.
  const trunk = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).replace(
    /^origin\//u,
    "",
  )
  const point =
    [trunk, "main", input.base ?? "", input.baseSha]
      .filter((ref) => ref !== "")
      .map((ref) => git(["merge-base", ref, "HEAD"]))
      .find((sha) => sha !== "") ?? input.baseSha
  const result = spawnSync("git", ["log", "--name-only", "--pretty=format:", point + "..HEAD"], {
    cwd: input.cwd,
    encoding: "utf8" as const,
    timeout: 15_000,
  })
  if (result.status !== 0) return []
  return [
    ...new Set(
      (result.stdout ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ]
}

/** Test files among the shipped paths: the ones a scoped run can check in seconds. */
/**
 * The runner that owns a test file, found from the file upward.
 *
 * pnpm hoists binaries per PACKAGE: a workspace root with fifteen entries had no mocha, while
 * `services/rest/node_modules/.bin` had it. Looking only at the root printed `not run`, the pass
 * shipped five times red, and the receipt was truthful the whole way.
 */
export const runnerFor = (input: {
  readonly root: string
  readonly file: string
}): { readonly dir: string; readonly command: string } | undefined => {
  const parts = input.file.split("/")
  let current = input.root
  for (let depth = parts.length - 1; depth >= 0; depth -= 1) {
    current = depth === 0 ? input.root : join(input.root, ...parts.slice(0, depth))
    for (const name of ["vitest", "jest", "mocha"]) {
      const candidate = join(current, "node_modules", ".bin", name)
      if (existsSync(candidate)) return { dir: current, command: candidate }
    }
  }
  return undefined
}
/**
 * The paths a brief names, as basenames.
 *
 * Three passes tonight consumed a brief and did unrelated work: 'two access regressions' shipped a
 * domain refactor, 'chat replies in page content' shipped vocabulary work, and both were recorded
 * `done`. A brief usually names a file, a rule or a command; when none of the changed paths appears
 * in the brief, the receipt can say so — not failed, because the work may be good, but mismatched.
 */
export const namedPathsInBrief = (text: string): ReadonlyArray<string> => {
  const found = new Set<string>()
  const pattern =
    /[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\.[A-Za-z]{1,5}\b|\b[A-Za-z0-9_-]+\.[A-Za-z]{1,5}\b/gu
  for (const match of text.matchAll(pattern)) {
    const token = match[0].replace(/:\d+.*$/u, "")
    const base = token.split("/").at(-1) ?? token
    if (/\.(?:ts|tsx|js|jsx|mjs|cjs|json|ya?ml|sql|md|html|css)$/u.test(base)) found.add(base)
  }
  return [...found]
}

/**
 * Whether a pass touched anything its brief named.
 *
 * `undefined` means the brief named no path and the question cannot be asked — silence, not a match.
 */
export const briefMatched = (input: {
  readonly brief: string
  readonly changed: ReadonlyArray<string>
}): boolean | undefined => {
  const named = namedPathsInBrief(input.brief)
  if (named.length === 0) return undefined
  const changedBases = new Set(input.changed.map((path) => path.split("/").at(-1) ?? path))
  return named.some((name) => changedBases.has(name))
}
export const testTargetsOf = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter(
    (path) =>
      /(?:^|\/)(?:test|tests|__tests__)\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path) ||
      /\/[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(path),
  )

export const selectShipPaths = async (input: {
  readonly id: string
  readonly status: string
  readonly repository?: string | undefined
  /**
   * Paths already dirty when the pass started. An untracked path that is *not* here was created
   * by this pass, and a pass's own new file ships with it — otherwise a test it wrote is left
   * unnamed, and a strict sweep then refuses to rescue it.
   */
  readonly preexisting?: ReadonlyArray<string> | undefined
  readonly home?: string | undefined
}): Promise<{
  readonly paths: ReadonlyArray<string>
  readonly scratch: ReadonlyArray<string>
  /** Shipped paths no event's contract text names: visible on the receipt, never refused. */
  readonly unnamed: ReadonlyArray<string>
}> => {
  const entries = input.status
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const raw = line.slice(3).trim()
      // A rename is `R  old -> new`; both ends are real paths and `git add` needs both.
      const paths = raw.includes(" -> ") ? raw.split(" -> ").map((path) => path.trim()) : [raw]
      // `XY path` in porcelain v1: a deletion in either column is a removal, and a removal of
      // workspace machinery is how a stray .factory/ note leaves history — the classifier must
      // not trap the only path that can clean it up.
      const deletion = line[0] === "D" || line[1] === "D"
      return { untracked: line.startsWith("??"), deletion, paths }
    })
  // Include consumed events: a finished pass's files are still that ticket's work, not scratch.
  const events = await readEvents({ id: input.id, home: input.home })
  const named = new Set(events.flatMap((event) => contractPaths(textOf(event.payload))))
  const namedDirectories = new Set([...named].map((path) => dirname(path)))
  // A new resolver/config file is often created beside a tracked edit and named by nothing in
  // the contract. It is part of the same change; leaving it untracked ships a branch that cannot
  // resolve its own imports. Scratch files stay scratch because they are not source paths.
  const changedDirectories = new Set(
    entries.filter((entry) => !entry.untracked).flatMap((entry) => entry.paths.map(dirname)),
  )
  const tracked =
    input.repository === undefined
      ? []
      : (spawnSync("git", ["-C", input.repository, "ls-files"], { encoding: "utf8" }).stdout ?? "")
          .split("\n")
          .filter(Boolean)
  const trackedStems = new Set(tracked.map((path) => basename(path).replace(/\.[^.]+$/u, "")))
  const paths: Array<string> = []
  const scratch: Array<string> = []
  for (const entry of entries) {
    for (const path of entry.paths) {
      // Only a caller that knows the start state can say a file is the pass's own; a sweep
      // knows nothing about the pass, so it keeps the contract-only rule.
      const own =
        entry.untracked && input.preexisting !== undefined && !input.preexisting.includes(path)
      // Workspace machinery is never a pass's work, tracked or not — but its deletion is a
      // repair, so `git rm .factory-continuity.md` ships while a new one does not.
      const machinery = !entry.deletion && isWorkspacePath(path)
      // A new test is the pass's evidence even when no event names it: the alternative is a
      // green receipt and a branch that cannot run the test it just wrote.
      const allowed = machinery
        ? false
        : !entry.untracked ||
          own ||
          isTestPath(path) ||
          named.has(path) ||
          isTestSibling(path, named, trackedStems) ||
          ([...namedDirectories].some(
            (directory) => dirname(path) === directory || dirname(path).startsWith(directory + "/"),
          ) &&
            isSourcePath(path)) ||
          (isSourcePath(path) && changedDirectories.has(dirname(path)))
      if (allowed) paths.push(path)
      else scratch.push(path)
    }
  }
  const unnamed = paths.filter((path) => !named.has(path))
  return { paths, scratch, unnamed }
}
