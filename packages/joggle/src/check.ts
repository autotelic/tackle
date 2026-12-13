import { Clock, Effect, FileSystem, Order, Path, Result } from "effect"
import * as AiError from "effect/ai/AiError"
import type { DecisionModel } from "effect/ai"
import { layer as atomsLayer, type Atoms } from "./atoms.ts"
import { isUnreachable, DecisionStats } from "./decision.ts"
import { answerPlans, budgetChunks, chunkPlans, partitionAnswered, type Plan, type PlanAnswers } from "./plans.ts"
import { describeQuestionCensus, questionnaireCensus } from "./questionnaire.ts"
import { emptyTypeIndex, loadTypeFacts, type TypeFactRequest, type TypeIndex } from "./typetrace.ts"
import {
  indexOfNodeTypes,
  loadDeclarationTypes,
  typesAtPositions,
  type NodeTypeIndex,
  type NodeTypeQuery,
} from "./typefacts.ts"
import { shortHash } from "./state.ts"
import { canonical } from "./canonical.ts"
import { sourceFingerprint } from "./fingerprint.ts"
import { loadParses } from "./parsecache.ts"
import { answerStoreBytes } from "./answer-store.ts"
import { createFactStore } from "./store.ts"
import {
  baselinePath,
  manifestOf,
  readBaseline,
  readStored,
  writeBaseline,
  writeStored,
} from "./run-cache.ts"
import { policy } from "./policy.ts"
import { VERSION } from "./version.ts"
import { Rules } from "./rules/index.ts"
import type { Loaded } from "./plugins.ts"
import { foldSiteDuplicates, funnelNotes, rankDiagnostics, type Report } from "./report.ts"
import {
  countUnjudged,
  everyFile,
  finding,
  inGraphScope,
  outcome,
  type PlannedRule,
  type Rule,
  type RuleOutcome,
  type Scope,
} from "./rule.ts"
import { isEnabled, severityFor, speaksAbout, unavailableFor, type JoggleConfig } from "./config.ts"
import {
  StoredRun,
  WorkspaceError,
  type Drop,
  type Diagnostic,
  type DecisionTotals,
  type Note,
  type Structure,
} from "./schema.ts"
import { Service as Tsgo } from "./tsgo.ts"
import {
  applyDeclarationTypes,
  discoverFiles,
  loadWorkspace,
  type Discovery,
  type Unit,
} from "./workspace.ts"
import type { ChangedSet } from "./git.ts"
import { contentMappersOf } from "./content-mappers.ts"
import { identityKeysOf } from "./identity.ts"
import { looksLikeSource } from "./source.ts"
import type { ImportGraph } from "./imports.ts"

/**
 * The drop stages that mean nobody judged the candidate.
 *
 * `declined` is the model looking and saying no; `gated` is a judgement below the
 * threshold. Both are answers. These three are not, and a baseline that lists their
 * consequences is a record of something that never happened.
 */
export const UNJUDGED_STAGES: ReadonlySet<string> = new Set([
  "unreadable",
  "no_evidence",
  "ceiling",
  "token",
  // The legacy spelling, so a stored run written before the split still totals.
  "budget",
])

/**
 * The size at which a growing ledger stops being a cache and starts being repository debt.
 *
 * GitHub warns above 50 MB per file and refuses above 100 MB, and every clone and CI
 * checkout pays. Well below that is already larger than a diff anyone reviews, so the note
 * fires early — at 8 MB — and names the cap rather than waiting for the warning.
 */
const CACHE_WARN_BYTES = 8 * 1024 * 1024

export interface Options {
  readonly cwd: string
  /** Explicit inputs. Empty means "whatever tsgo says the project is". */
  readonly paths: ReadonlyArray<string>
  /** Rule ids to run. Absent means every rule. */
  readonly rules: ReadonlyArray<string> | undefined
  /** Carry tsgo's own diagnostics in the same report. */
  readonly typecheck: boolean
  /**
   * Resolve every declaration's type through the compiler's trace.
   *
   * Opt-in because it typechecks the whole program, and cached by the run
   * manifest so an unchanged repository pays for it once. With it, the evidence a
   * judged rule sends carries the resolved type, and the type-aware rules run.
   */
  readonly types: "off" | "trace"
  /**
   * Input tokens this run may spend on judgement. Absent means the policy's
   * default. CI sets it low, because a push pays only for evidence never judged
   * before and a runaway should stop rather than spend.
   */
  readonly maxInputTokens?: number | undefined
  /** Use tsgo for project discovery instead of walking directories. */
  readonly useTsgo: boolean
  /**
   * Files to read as prose whatever their extension.
   *
   * A commit message has no extension and a pull request body arrives from an
   * API, so neither can be discovered. Named here, they are judged beside the
   * documentation they belong with.
   */
  readonly prose?: ReadonlyArray<string> | undefined
  /**
   * Judge the named documents and nothing else.
   *
   * A commit-msg hook runs on every commit, so the walk and the parser are a cost
   * a gate cannot pay. With this set, discovery is skipped and only the named
   * documents reach the workspace.
   */
  readonly proseOnly?: boolean | undefined
  /**
   * Allow `tsc` to execute content-mapper packages declared in tsconfig.
   *
   * Off unless the run asked for it: a mapper is arbitrary code named by the
   * repository. The coverage note is emitted either way, because enabling the
   * compiler does not teach joggle's own parser a new file format.
   */
  readonly runExternalCode?: boolean | undefined
  /**
   * True when the caller chose where judgements are stored. If they did not,
   * joggle refuses to persist evidence for files that live outside the analysis
   * root -- otherwise analysing another repository from here would write that
   * repository's source into this one's committed cache.
   */
  readonly cacheDirExplicit: boolean
  /** Where the committed artifacts live: judgements and the baseline. */
  readonly cacheDir: string
  /**
   * Where the ephemeral run cache lives. Defaults to the committed cache
   * directory, but the caller normally points it at the machine cache so that a
   * run writes nothing into the repository it is analysing.
   */
  readonly runCacheDir?: string | undefined
  /** Rules, severities and exceptions, from joggle.config.json. */
  readonly config: JoggleConfig
  /** Rules loaded from `plugins`, fingerprinted. */
  readonly plugins?: Loaded | undefined
  /** Replay the stored run when nothing the output depends on has changed. */
  readonly replayUnchanged: boolean
  /**
   * Answer "what did this change introduce" instead of "what is wrong with the
   * repository". Candidate generation is restricted to declarations that moved,
   * and the stored run is left alone because a scoped run is not a full run.
   */
  readonly changed: boolean
  /**
   * Files that differ from a git base, as root-relative paths.
   *
   * This is the PR-shaped scope: `--since main` or `--pr 123` computes it from
   * git rather than from the stored run, so the first run in a fresh clone is
   * already scoped. Candidate generation is restricted to these files; the
   * soundness argument is the same one `--changed` rests on, because a new
   * finding always has at least one changed member.
   */
  readonly changedPaths?: ReadonlyArray<string> | undefined
  /**
   * Files the git base saw as pure renames. Content rules ignore them; the graph
   * rules read them, because a move can create a new relationship.
   */
  readonly movedPaths?: ReadonlyArray<string> | undefined
  /**
   * A human name for the git base the scope came from, for the note that says
   * the base produced nothing. Absent for a stored-run scope.
   */
  readonly changedBase?: string | undefined
  /** Report only findings that are not already accepted in this baseline. */
  readonly baselinePath: string | undefined
  /** Write the current findings as the accepted baseline. */
  readonly updateBaselinePath: string | undefined
  /**
   * Write a ledger from a scoped run anyway.
   *
   * A scoped run's identities are not a subset of a full run's: the same site can fold to a
   * different survivor when the candidates outside the scope are missing, so a ledger written
   * from a partial view can be missing exactly the identity CI's full run reports. Soundness
   * here rests on aliases existing (protocol), not on discipline.
   */
  readonly allowScopedBaseline?: boolean | undefined
  /** Answer from the cache and never write it: a gate does not edit the tree it judges. */
  readonly readOnly?: boolean | undefined
  /**
   * Include the analysed file paths in the report's discovery block.
   *
   * The only honest way to answer "why does this tree see 95 findings and that one 0" is to
   * diff the two file lists; everything else is inference.
   */
  readonly listFiles?: boolean | undefined
  /**
   * Union with the identities already in the update target instead of replacing them.
   *
   * A scoped run (`--since`) judges every candidate in its own files completely, so its
   * identities are a reviewable, pull-request-sized set. Merging that set into the committed
   * ledger adds only what the branch introduced, without re-judging the repository.
   */
  readonly mergeBaseline?: boolean | undefined
  /**
   * Write the baseline even though some candidates were not judged.
   *
   * A baseline is the record of what was reviewed, and an unjudged candidate was
   * not reviewed: writing one accepts a finding (or misses one) nobody looked at.
   * The refusal is the default, and this is the explicit way past it.
   */
  readonly allowUnjudgedBaseline?: boolean | undefined
}

const reasonOf = (error: AiError.AiError): string => error.message

const typecheckFindings = (output: ReadonlyArray<{ readonly file: string; readonly line: number; readonly column: number; readonly severity: "error" | "warning"; readonly code: string; readonly message: string }>): ReadonlyArray<Diagnostic> =>
  output.map((diagnostic) =>
    finding({
      ruleId: "joggle/typecheck",
      severity: diagnostic.severity === "error" ? "error" : "warn",
      message: `${diagnostic.code}: ${diagnostic.message}`,
      location: { file: diagnostic.file, line: diagnostic.line, column: diagnostic.column },
      judged: false,
    }),
  )

/* -------------------------------------------------------------------------- */
/* Run manifest                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Which files moved since the stored run.
 *
 * A content hash cannot see a rename directly, but it can see one indirectly: a
 * path that is new whose bytes match a path that is gone is a move, not a new
 * declaration. Splitting it out is the same distinction the git scope makes, so
 * `--changed` and `--pr` answer a move the same way.
 */
const changedSince = (stored: StoredRun, hashOf: ReadonlyMap<string, string>): ChangedSet => {
  const before = new Map(stored.sources.map((source) => [source.path, source.hash]))
  const byHash = new Map<string, Array<string>>()
  for (const [path, hash] of before) {
    const list = byHash.get(hash)
    if (list === undefined) byHash.set(hash, [path])
    else list.push(path)
  }
  const changed = new Set<string>()
  const moved = new Set<string>()
  for (const [file, hash] of hashOf) {
    const prior = before.get(file)
    if (prior === hash) continue
    // A new path whose content matches a path that is gone is the same bytes
    // under a new name.
    const twin = (byHash.get(hash) ?? []).some((path) => !hashOf.has(path))
    if (prior === undefined && twin) moved.add(file)
    else changed.add(file)
  }
  for (const file of before.keys()) {
    if (!hashOf.has(file)) changed.add(file)
  }
  return { changed: [...changed], renamed: [...moved] }
}

/** Exported declaration names by root-relative path. */
const exportsOf = (workspace: {
  readonly units: ReadonlyArray<{ readonly file: string; readonly name: string; readonly exported: boolean }>
}): ReadonlyMap<string, ReadonlyArray<string>> => {
  const out = new Map<string, Array<string>>()
  for (const unit of workspace.units) {
    if (!unit.exported) continue
    const names = out.get(unit.file)
    if (names === undefined) out.set(unit.file, [unit.name])
    else names.push(unit.name)
  }
  return out
}

/**
 * A change to a file's EXPORTS can move what a dependent's type names resolve
 * to, so dependents come into scope -- but only then.
 *
 * Closing over importers unconditionally looked harmless and was not: a
 * body-only edit to one widely-imported file pulled 190 files into scope, which
 * is most of the analysis back again for a change that could not have affected
 * any of them.
 */
const affectedBy = ({
  changed,
  imports,
  before,
  after,
}: {
  readonly changed: ReadonlySet<string>
  readonly imports: ImportGraph
  readonly before: ReadonlyMap<string, ReadonlyArray<string>>
  readonly after: ReadonlyMap<string, ReadonlyArray<string>>
}): ReadonlySet<string> => {
  const out = new Set(changed)
  for (const file of changed) {
    const was = [...(before.get(file) ?? [])].sort(Order.String).join(",")
    const now = [...(after.get(file) ?? [])].sort(Order.String).join(",")
    if (was === now) continue
    for (const edge of imports.importersOf.get(file) ?? []) out.add(edge.importer)
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* The run                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * One pass over the workspace: deterministic candidates, then judgement for
 * the rules that ask for it, then a single sorted report.
 */
export const checkRepository = Effect.fn("joggle.check")(function* (options: Options) {
  const started = yield* Clock.currentTimeMillis
  // The rule set comes from the context, where a plugin's rules have already
  // been merged with the built-in ones. A run does not know or care where a rule
  // came from: a plugin rule is selectable, configurable, severable and ignorable
  // like any other, which is what a registry buys over an array.
  const universe: ReadonlyArray<Rule | PlannedRule> = yield* Rules
  const selected = (
    options.rules === undefined
      ? universe
      : universe.filter((rule) => options.rules?.includes(rule.id) === true)
  ).filter((rule) => isEnabled(options.config, rule.id, rule.severity))

  const decisionStats = yield* DecisionStats
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const discovered =
    options.proseOnly !== true && options.paths.length === 0 && options.useTsgo
      ? yield* (yield* Tsgo).listFiles(options.cwd).pipe(Effect.orElseSucceed(() => undefined))
      : undefined

  const discoverStarted = yield* Clock.currentTimeMillis
  // A prose-only run skips the walk and the parser: it happens on every commit.
  const discovery: Discovery =
    options.proseOnly === true
      ? {
          files: [],
          prose: [],
          skippedExtensions: [],
          truncated: false,
          ignored: 0,
          ignoredDirectories: 0,
        }
      : yield* discoverFiles(options.cwd, options.paths, discovered)
  const files = discovery.files

  // A run that found no source files did not pass. Reporting "0 problems" for an
  // empty file set is the worst output this program can produce, because it looks
  // exactly like success -- and that is how the architecture rules measured
  // nothing at all while appearing clean, when the tool was invoked with no path
  // argument and TypeScript discovery came back empty.
  // A run given prose to judge is not empty even when the tree has no source: a
  // commit message is the whole input, and the guard below exists to stop a run
  // reporting "0 problems" over an empty file set.
  if (files.length === 0 && (options.prose ?? []).length === 0) {
    // Name the source of the emptiness. The old message blamed a missing path
    // argument even when one was given, and even when the real cause was tsgo
    // returning a list that did not survive the root comparison.
    const where =
      discovered !== undefined
        ? "tsgo listed no source files under " + options.cwd
        : options.paths.length === 0
          ? "no source files under " + options.cwd
          : "no source files under " + options.paths.join(", ") + " in " + options.cwd
    return yield* WorkspaceError.make({ path: options.cwd, operation: "discover", cause: new Error(where) })
  }

  // Read once. The manifest needs the content, and a miss hands the same text to
  // the parser rather than reading the tree twice.
  const contents = new Map<string, string>()
  for (const absolute of files) {
    const text = yield* Effect.orElseSucceed(fs.readFileString(absolute), () => undefined)
    if (text !== undefined) contents.set(absolute, text)
  }
  const discoverMs = (yield* Clock.currentTimeMillis) - discoverStarted

  // The tool's own source, which is also the parse cache's version: the parser is
  // part of the tool, so an entry produced by a different parser is not a cache
  // hit, it is a wrong answer.
  const toolFingerprint = [
    yield* sourceFingerprint(policy.analysisVersion),
    ...(options.plugins?.fingerprints ?? []),
  ].join("\u0000")
  // The config and the run's own switches decide what is reported, so they travel
  // in the manifest beside the rule ids. The rule set says WHICH rules ran; this
  // says how they were configured to answer, and a stored run replayed across a
  // config edit is a report for a repository that no longer exists. `canonical`
  // rather than `JSON.stringify`, so a config that was only reordered is the same
  // configuration.
  const settings = shortHash(
    canonical({
      config: options.config,
      types: options.types,
      typecheck: options.typecheck,
      useTsgo: options.useTsgo,
      runExternalCode: options.runExternalCode ?? false,
      maxInputTokens: options.maxInputTokens ?? null,
    }),
  )
  const manifest = manifestOf({
    root: options.cwd,
    files,
    contents,
    ruleIds: selected.map((rule) => rule.id),
    tool: toolFingerprint,
    settings,
  })
  const hashOf = new Map(
    files.map((file) => [path.relative(options.cwd, file), shortHash(contents.get(file) ?? "")]),
  )

  const finish = (report: Report): Effect.Effect<Report, WorkspaceError> =>
    Effect.gen(function* () {
      let diagnostics = report.diagnostics
      const notes: Array<Note> = []
      if (options.baselinePath !== undefined) {
        const known = yield* readBaseline(fs, path, baselinePath(path, options.baselinePath))
        if (known !== undefined) {
          const before = diagnostics.length
          diagnostics = diagnostics.filter(
            (entry) => entry.identity === undefined || !known.has(entry.identity),
          )
          notes.push({
            ruleId: "joggle",
            reason: `${before - diagnostics.length} finding(s) already in the baseline were not reported`,
          })
        }
      }
      // The census line the budget used to lack: a run that stopped judging says HOW MANY
      // candidates nobody looked at, so it is one number to read rather than a count per
      // rule to add up. `declined` is an answer and is not in here.
      const unjudged = report.drops.filter((drop) => UNJUDGED_STAGES.has(drop.stage)).length
      if (unjudged > 0) {
        notes.push({
          ruleId: "joggle",
          reason: `${unjudged} candidate(s) were not judged (unreadable, no evidence, past a rule's ceiling, or past the run's token budget); a baseline written now would ratify what nobody looked at`,
        })
      }
      if (options.updateBaselinePath !== undefined) {
        const target = baselinePath(path, options.updateBaselinePath)
        // A scoped run is for the gate. Acceptance is a full-run act until folded findings
        // carry the identities they absorbed, because which survivor wins a fold depends on
        // what ran -- so a scoped accept can miss the identity a full run reports, silently.
        const scoped = options.changed === true || options.changedPaths !== undefined
        if (scoped && options.allowScopedBaseline !== true) {
          return yield* WorkspaceError.make({
            path: options.updateBaselinePath,
            operation: "baseline",
            cause: new Error(
              `refusing to write ${target} for a scoped run: a scoped run's identities are not a subset of a full run's — the same site can fold to a different survivor when candidates outside the scope are missing — so this ledger could be missing the identity a full run reports. Accept with one full run (at the head of a stack), or pass --allow-scoped-baseline to accept the risk. Unscoped runs are unaffected.`,
            ),
          })
        }
        if (unjudged > 0 && options.allowUnjudgedBaseline !== true) {
          /*
           * Name the LIMIT, not a knob that cannot move it.
           *
           * A run that stops at a per-rule candidate ceiling reports the same "unjudged" count as
           * one that ran out of tokens, and the earlier message pointed at --max-tokens for both:
           * raising it beyond 1e9 changed nothing, because the slice is a constant in the policy.
           * The drops already carry the reason per rule, so the refusal quotes them.
           */
          const ceilings = new Map<string, number>()
          for (const drop of report.drops) {
            if (drop.stage !== "ceiling") continue
            const key = drop.ruleId + ": " + drop.reason
            ceilings.set(key, (ceilings.get(key) ?? 0) + 1)
          }
          const largest = [...ceilings]
            .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
            .slice(0, 3)
            .map(([cause, count]) => cause + " (" + String(count) + ")")
          return yield* WorkspaceError.make({
            path: options.updateBaselinePath,
            operation: "baseline",
            cause: new Error(
              `refusing to write ${options.updateBaselinePath}: ${unjudged} candidate(s) were not judged. ` +
                "Judging needs a model key in this run's environment (TYPESAFE_API_KEY); without one, " +
                "the same findings are named from what the rule could see alone, so a ledger written " +
                "now would not match a judged run. " +
                (largest.length === 0
                  ? ""
                  : "The largest causes were " + largest.join("; ") + " — these are per-rule " +
                    "ceilings, not the token budget, and --max-tokens cannot raise them. ") +
                "If the limit was the run's token budget, raise --max-tokens or " +
                "decision.maxInputTokens instead. Or run scoped (--since <base>) to see the " +
                "change judged with a pull request's budget — a scoped run reports the gate's " +
                "answer but cannot write the ledger. Pass --allow-unjudged-baseline only to " +
                "accept the unjudged debt itself.",
            ),
          })
        }
        const fresh = report.diagnostics
          .map((entry) => entry.identity)
          .filter((identity): identity is string => identity !== undefined)
        // A scoped run reports only what it judged in its own files; writing it alone would
        // truncate the ledger to this pull request's identities. Merging keeps the accepted
        // state and adds the run's — the hand-union an adopter had to do by hand.
        const known = options.mergeBaseline === true ? yield* readBaseline(fs, path, target) : undefined
        const identities = known === undefined ? fresh : [...known, ...fresh]
        yield* writeBaseline(fs, path, target, identities)
        // An empty ledger is still a ledger: without this line a caller's merge step has to
        // infer "nothing new" from an empty array, or worse, from a file it never looked for.
        if (fresh.length === 0) {
          notes.push({
            ruleId: "joggle",
            reason: `wrote 0 identities to ${target}: nothing new to accept`,
          })
        }
        // A finding with no identity is one no baseline can ever hold: it survives every run
        // and no accept quiets it. Saying so is the difference between "accepted" and
        // "accepted, and these will be back".
        const unnameable = report.diagnostics.filter(
          (entry) => entry.identity === undefined,
        ).length
        if (unnameable > 0) {
          notes.push({
            ruleId: "joggle",
            reason:
              unnameable +
              " finding(s) declare no identity, so no baseline can accept them; they will appear in every run",
          })
        }
      }
      return notes.length === 0
        ? { ...report, diagnostics }
        : { ...report, diagnostics, notes: [...report.notes, ...notes] }
    })

  const runCache = options.runCacheDir ?? options.cacheDir

  const stored = yield* readStored(fs, path, runCache)
  // A git-scoped run is not the whole repository, so the whole repository's
  // stored report is not a replay of it.
  if (options.replayUnchanged && options.changedPaths === undefined) {
    if (stored !== undefined && stored.manifest === manifest) {
      return yield* finish({
        diagnostics: stored.diagnostics,
        files: stored.files,
        rules: stored.rules,
        skipped: stored.skipped,
        drops: stored.drops ?? [],
        notes: [
          {
            ruleId: "joggle",
            reason: `replayed the previous run: nothing it depends on changed across ${stored.files} files`,
          },
          // The stored run's own notes -- the funnel, the skipped judged rules,
          // the counts -- are part of the report it replayed. Dropping them made
          // a replay look like a run that had nothing to say.
          ...stored.notes,
        ],
        structure: stored.structure ?? { concepts: 0, declarations: 0, duplicated: 0, overloaded: 0 },
        // The census travels with the report it describes. Recomputing it on replay is not
        // possible -- the plans the replay skips are what produced it -- and dropping it made a
        // replayed run, which is the common case in a room, the one run with no denominator.
        census: stored.census ?? [],
        unjudged: stored.unjudged ?? (stored.census ?? []).reduce((sum, rule) => sum + rule.unjudged, 0),
        timings: [{ phase: "replay-check", ms: discoverMs }],
        // This run spent nothing, so it reports nothing spent.
        decision: { requests: 0, replayed: 0, judged: 0, calls: 0, unavailable: 0, inputTokens: 0, outputTokens: 0 },
        elapsedMs: (yield* Clock.currentTimeMillis) - started,
        replayed: true,
      })
    }
  }

  // The compiler's view, when the caller asked for it. This typechecks the whole
  // program, so it is opt-in and cached by the run manifest: an unchanged
  // repository reuses the trace it already paid for.
  const typeIssues: Array<string> = []
  let types: TypeIndex = emptyTypeIndex
  let typesFrom: "cache" | "trace" | "none" = "none"
  if (options.types === "trace") {
    const loaded = yield* loadTypeFacts({
      root: options.cwd,
      cacheDir: runCache,
      tool: toolFingerprint,
      manifest,
    } satisfies TypeFactRequest)
    types = loaded.index
    typesFrom = loaded.loadedFrom
    typeIssues.push(...loaded.issues)
  }

  const workspaceStarted = yield* Clock.currentTimeMillis
  // The parse cache is a performance artifact, like the run cache and the wire
  // cache, so it lives in the machine cache and never in the repository.
  const parseCache = yield* loadParses({ cacheDir: runCache, tool: toolFingerprint })
  const workspace = yield* loadWorkspace(options.cwd, options.paths, {
    discovered: files,
    contents,
    parses: parseCache.parses,
    types,
    // Discovery's Markdown and the caller's named files read in one place. The
    // walk's own list is passed here because a caller that supplies `discovered`
    // skips the walk that would have carried it.
    proseFiles: [
      ...discovery.prose,
      ...(options.prose ?? []).map((file) => path.resolve(options.cwd, file)),
    ],
  })
  // Written after the load, and only when something was actually parsed.
  yield* parseCache.save

  // Facts are derived and machine-local, unlike the reviewed answer ledger. The
  // handle is passed to the rules that read fragments, and it opens the database
  // on the first rule that asks for a fragment set.
  const factStore = createFactStore(options.cwd)

  // What each declaration IS, according to the compiler. On by default and
  // separate from the trace: the trace is a whole-program side channel for the
  // facts a guard needs, while this is the per-declaration answer every type
  // rule reads. It needs tsgo, so a run that declined the compiler declines
  // this too -- and says so, rather than resolving nothing silently.
  let declarationFacts: { readonly applied: number; readonly from: string; readonly truncated: number; readonly unresolved: number } | undefined
  if (options.useTsgo && workspace.units.length > 0) {
    const declarations = yield* loadDeclarationTypes({
      root: options.cwd,
      tsconfig: policy.typeFacts.tsconfig,
      cacheDir: runCache,
      tool: toolFingerprint,
      manifest,
      maxMembers: policy.typeFacts.maxMembers,
      maxStrings: policy.typeFacts.maxStrings,
      // A type reference becomes the target declaration's content id, so the
      // canonical id dies on a real change to the target, not on its rename.
      identity: identityKeysOf({ workspace, root: options.cwd }),
      requests: workspace.units.map((unit) => ({ file: unit.file, position: unit.namePosition })),
    })
    for (const issue of declarations.issues) typeIssues.push(issue)
    declarationFacts = {
      applied: applyDeclarationTypes(workspace, declarations.index),
      from: declarations.resolvedFrom,
      truncated: declarations.truncated,
      unresolved: declarations.unresolved,
    }
  }

  // The checker's type at the nodes a rule asks about, by offset. One program,
  // a bounded request list, and only with `--types`: it costs what the trace
  // costs, and the join by offset is the one the declaration trace cannot make.
  let nodeTypes: NodeTypeIndex | undefined
  if (options.types === "trace") {
    const requests = workspace.files
      .flatMap((file) => file.facts.returns.map((entry) => ({ file: file.path, position: entry.start })))
      .slice(0, 2000)
    if (requests.length > 0) {
      const found = yield* Effect.tryPromise(() =>
        typesAtPositions({ cwd: options.cwd, tsconfig: "tsconfig.json", requests } satisfies NodeTypeQuery),
      ).pipe(Effect.orElseSucceed(() => ({ found: [], unresolved: 0 })))
      nodeTypes = indexOfNodeTypes(found.found)
    }
  }
  const timings: Array<{ phase: string; ms: number }> = [
    { phase: "workspace", ms: (yield* Clock.currentTimeMillis) - workspaceStarted },
  ]

  const diagnostics: Array<Diagnostic> = []
  const skipped: Array<Note> = []
  const notes: Array<Note> = []
  for (const issue of typeIssues) notes.push({ ruleId: "joggle", reason: issue })
  // A project can declare content mappers for formats joggle cannot parse. The
  // compiler may check them (when the run opted in), but the rule report does
  // not index them, and a file count that silently omits a third of the tree is
  // the failure `source.ts` exists to prevent.
  const mappers = yield* contentMappersOf(options.cwd)
  const declared = mappers.flatMap((mapper) => mapper.extensions)
  const unindexed = declared.filter((extension) => !looksLikeSource("file" + extension))
  if (unindexed.length > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        "tsconfig declares content mappers for " +
        unindexed.join(", ") +
        "; joggle indexes TypeScript and Astro only, so those files are not in the rule report" +
        (options.runExternalCode === true
          ? " (tsc ran the mappers, so typecheck diagnostics may still cover them)"
          : " (tsc did not run them either: pass --run-external-code to enable the mapper)"),
    })
  }

  // A file outside the root produces a "../" relative path. Its evidence has no
  // business in a cache whose location nobody chose.
  const escaping = workspace.files.filter((file) => file.path.startsWith(".."))
  const breach = !options.cacheDirExplicit && escaping.length > 0
  if (breach) {
    const first = escaping[0]
    diagnostics.push(
      finding({
        ruleId: "joggle/cache-boundary",
        severity: "error",
        message: `Analysed files live outside the project root (${first?.path ?? "?"}), so judgements would be persisted into a cache that does not own that code.`,
        help: "Pass --cache-dir pointing outside the analysed tree, or run joggle from the analysed project's root.",
        location: { file: first?.path ?? ".", line: 1, column: 1 },
        judged: false,
      }),
    )
  }

  const effective = breach ? selected.filter((rule) => !rule.judged) : selected
  if (breach) {
    for (const rule of selected) {
      if (rule.judged) {
        skipped.push({ ruleId: rule.id, reason: "cache boundary: evidence would cross repositories" })
      }
    }
  }

  // Scope after the workspace is loaded: closing over the import graph needs it.
  let scope: Scope = everyFile
  if (options.changedPaths !== undefined) {
    const changed = new Set(options.changedPaths)
    const moved = new Set(options.movedPaths ?? [])
    scope = { changed, moved }
    const base = options.changedBase === undefined ? "the git base" : options.changedBase
    notes.push({
      ruleId: "joggle",
      reason:
        changed.size === 0
          ? "the changed-file list for " + base + " is empty: nothing is in scope, so this run reports nothing"
          : "scoped to " +
            changed.size +
            " file(s) that differ from " +
            base +
            (moved.size === 0
              ? ""
              : " and " + moved.size + " pure rename(s), which the content rules skip") +
            ": this answers what the change introduced, not what is wrong with the repository",
    })
  } else if (options.changed) {
    if (stored === undefined) {
      notes.push({
        ruleId: "joggle",
        reason: "scoped run with no stored run to compare against: every file is in scope",
      })
    } else {
      const since = changedSince(stored, hashOf)
      const beforeExports = new Map(
        (stored.sources ?? []).map((source) => [source.path, source.exports]),
      )
      const affected = affectedBy({
        changed: new Set(since.changed),
        imports: workspace.imports,
        before: beforeExports,
        after: exportsOf(workspace),
      })
      scope = { changed: affected, moved: new Set(since.renamed) }
      notes.push({
        ruleId: "joggle",
        reason:
          `scoped to ${affected.size} file(s) that moved` +
          (since.renamed.length === 0
            ? ""
            : ` and ${since.renamed.length} pure rename(s), which the content rules skip`) +
          ": this answers what the change introduced, not what is wrong with the repository",
      })
    }
  }

  const drops: Array<Drop> = []

  // The engine, in two phases.
  //
  // Phase one: every planned rule does its deterministic work and hands over its
  // questions. Phase two: the engine answers every rule's questions, batched, and
  // each rule reads its own answers. A rule that answered its own questions could
  // not share a request with any other, which is the reason for the split.
  //
  // A plain rule -- deterministic, or judged but not batched -- runs as it always
  // did. One atom store serves the whole run.
  const isPlanned = (rule: Rule | PlannedRule): rule is PlannedRule => "plan" in rule
  const plannedRules = effective.filter(isPlanned)
  const plainRules = effective.filter((rule): rule is Rule => !isPlanned(rule))

  type RuleResult = Result.Result<RuleOutcome, AiError.AiError>

  const engine = Effect.gen(function* () {
    const ruleTimings = new Map<string, number>()
    const phases = yield* Effect.forEach(
      plannedRules,
      (rule) =>
        Effect.gen(function* () {
          const ruleStarted = yield* Clock.currentTimeMillis
          const result = yield* rule.plan(workspace, scope, { config: options.config, nodeTypes, store: factStore }).pipe(
            Effect.map((value) => Result.succeed(value)),
            Effect.catch((error) => Effect.succeed(Result.fail(error))),
          )
          ruleTimings.set(rule.id, (yield* Clock.currentTimeMillis) - ruleStarted)
          return result
        }),
      { concurrency: "unbounded" },
    )

    // A plan is judged only when one of its files is in the run's scope. This is
    // the enforcement, not a convention: a rule that filters nothing still
    // cannot spend a token on a candidate the run is not about, because the
    // engine never sends it and its answer is never read.
    const inScopePlan = (plan: Plan<unknown>): boolean =>
      scope.changed === undefined || plan.concerns.some((file) => inGraphScope(scope, file))
    const askedPerRule = phases.map((phase) =>
      Result.isSuccess(phase) ? phase.success.plans.filter(inScopePlan) : [],
    )
    const allPlans = askedPerRule.flat()

    // The shape gate runs over every collected questionnaire BEFORE anything is
    // sent. It is a report, not a silent rewrite: the measured corpus contains
    // working questions that a threshold rejects, and the rung asks for those to
    // be named rather than edited to fit a number. A question that reaches the
    // provider without this line was never checked against `docs/jev.md`.
    const census = questionnaireCensus(allPlans)
    notes.push({ ruleId: "joggle", reason: describeQuestionCensus(census) })

    // ONE request is the goal, and the provider's token ceiling is the reason it
    // cannot always be one: a whole run's evidence can exceed it, and an oversized
    // request comes back as max_tokens_exceeded, which every judged rule then
    // reads as unreadable. So the plans are cut into requests that fit, and each is
    // answered from the per-decision cache first, so a chunk boundary does not
    // cost a re-judgement.
    /*
     * The ledger is resolved BEFORE the chunking, because the budget is charged for what will
     * go to the wire. Chunking first charged the estimate for plans that would have replayed for
     * free -- a warm run could be budget-blocked from questions it already had answers to -- and
     * the over-budget set then relabelled those subjects' drops, turning one over-budget chunk
     * into one "budget" drop per subject inside it. The plan builder knows the cache; the budget
     * must be asked there, not recomputed afterwards.
     */
    const answeredBefore = yield* partitionAnswered(allPlans)
    const pendingPlans = answeredBefore.pending
      .map((index) => allPlans[index])
      .filter((plan): plan is Plan<unknown> => plan !== undefined)
    const chunks = yield* chunkPlans(pendingPlans, policy.decision.maxRequestChars)
    const ceiling = options.maxInputTokens ?? policy.decision.maxInputTokens
    const { allowed, overBudget, estimated } = budgetChunks(chunks, ceiling)
    // The denominator of the progress line: every question this run will resolve, replayed or
    // judged. Set here because the plans are built after the judgement layer exists.
    yield* decisionStats.setTotal(
      answeredBefore.records.size + allowed.reduce((sum, chunk) => sum + chunk.plans.length, 0),
    )

    // A chunk that fails is CUT AND RETRIED, not abandoned.
    //
    // The provider occasionally returns a distribution that does not sum to 1, and
    // Effect's validation fails the whole request for it. With one candidate per
    // request that cost one candidate; with a batch it costs the batch, and every
    // rule reading it sees unreadable. Halving the request changes what the model
    // is asked, so a bad answer usually does not repeat.
    const answerChunk: (
      plans: ReadonlyArray<Plan<unknown>>,
      retried?: boolean,
    ) => Effect.Effect<
      ReadonlyArray<unknown>,
      AiError.AiError,
      Atoms | PlanAnswers | DecisionModel.DecisionModel
    > = (plans, retried = false) =>
      answerPlans(plans).pipe(
        Effect.catch((error) =>
          // A model that was never reached is not a bad answer: retrying it would
          // ask the same unreachable model again, and the engine needs the error
          // to know the rule was skipped rather than judged.
          isUnreachable(error)
            ? Effect.fail(error)
            : plans.length <= 1
              // A lone request is one candidate, and the provider sometimes
              // returns a distribution that does not sum to 1. That is not a
              // judgement, so ask once more before giving the candidate up --
              // the provider is nondeterministic, and losing a candidate to a
              // malformed decimal is an instrument fault, not an answer.
              ? retried
                ? Effect.fail(error)
                : answerChunk(plans, true)
              : Effect.gen(function* () {
                  const half = Math.ceil(plans.length / 2)
                  const left = yield* answerChunk(plans.slice(0, half)).pipe(
                    Effect.orElseSucceed(() => plans.slice(0, half).map(() => undefined)),
                  )
                  const right = yield* answerChunk(plans.slice(half)).pipe(
                    Effect.orElseSucceed(() => plans.slice(half).map(() => undefined)),
                  )
                  return [...left, ...right]
                }),
        ),
      )
    const chunkResults = yield* Effect.forEach(
      allowed,
      (chunk) =>
        answerChunk(chunk.plans).pipe(
          Effect.map((values) => Result.succeed(values)),
          Effect.catch((error) => Effect.succeed(Result.fail(error))),
        ),
      { concurrency: policy.decision.requestConcurrency },
    )
    // One slot per plan, in the order the rules built them: an answered plan reads straight from
    // the ledger, an asked one from its chunk, and a budget-excluded or failed one stays
    // undefined -- which is what every rule already reads as "no answer".
    const values: Array<unknown> = allPlans.map(() => undefined)
    for (const [index, record] of answeredBefore.records) {
      values[index] = allPlans[index]?.read(record)
    }
    let failure: AiError.AiError | undefined
    const allowedSet = new Set(allowed)
    let resultIndex = 0
    let base = 0
    for (const chunk of chunks) {
      const start = base
      base += chunk.plans.length
      if (!allowedSet.has(chunk)) continue
      const result = chunkResults[resultIndex]
      resultIndex += 1
      if (result !== undefined && Result.isFailure(result)) {
        failure ??= result.failure
        continue
      }
      if (result === undefined) continue
      result.success.forEach((value, offset) => {
        const index = answeredBefore.pending[start + offset]
        if (index !== undefined) values[index] = value
      })
    }
    // A rule and a subject, not the subject alone: two rules can share a subject, and a
    // subject-only match relabelled drops for rules whose plan the budget never excluded.
    const overBudgetKeys = new Set(overBudget.map((plan) => plan.ruleId + "\u0000" + plan.subject))
    if (overBudget.length > 0) {
      notes.push({
        ruleId: "joggle",
        reason:
          overBudget.length +
          " plan(s) did not fit the run's token budget of " +
          ceiling +
          " token(s) (" +
          estimated +
          " estimated for the plans that were sent); a rule's own candidate ceiling reports separately",
      })
    }

    const plannedOutcomes: Array<{
      readonly rule: PlannedRule
      readonly result: RuleResult
      readonly ms: number
    }> = []
    // The engine's own count of what it asked and what came back, per rule.
    //
    // Drops cannot be this number: on a keyless run an unreachable answer leaves no drop at all
    // (1,889 plans on this repository), and some rules drop candidates they never planned. The
    // subtraction below is the count; the drops are the reason breakdown, and consumers read
    // this rather than summing stages.
    const ruleCensus: Array<{ ruleId: string; asked: number; answered: number; unjudged: number }> = []
    let offset = 0
    plannedRules.forEach((rule, index) => {
      const phase = phases[index]
      const ms = ruleTimings.get(rule.id) ?? 0
      if (phase === undefined) {
        plannedOutcomes.push({ rule, result: Result.succeed(outcome([])), ms })
        return
      }
      if (Result.isFailure(phase)) {
        plannedOutcomes.push({ rule, result: Result.fail(phase.failure), ms })
        return
      }
      const planned = phase.success
      const asked = askedPerRule[index] ?? []
      const start = offset
      offset += asked.length
      // The run's answer for this rule: the rule's own setting, the run's
      // `unavailable`, or the rule's declaration. `propagate` steps the rule
      // aside; `count` keeps it but counts the candidates no judgement reached.
      const unavailable = unavailableFor(options.config, rule.id, rule.onUnavailable)
      // No judgement and a rule that cannot stand without one: the engine reports
      // it as skipped. A rule with no questions is IDLE, not skipped.
      if (asked.length > 0 && failure !== undefined && isUnreachable(failure) && unavailable === "propagate") {
        plannedOutcomes.push({ rule, result: Result.fail(failure), ms })
        return
      }
      // The rule's reader indexes its own full plan list, so the answers go back
      // in that shape: the asked ones in order, undefined for the rest.
      const askedValues = values.slice(start, start + asked.length)
      const answered = askedValues.filter((value) => value !== undefined).length
      ruleCensus.push({ ruleId: rule.id, asked: asked.length, answered, unjudged: asked.length - answered })
      let cursor = 0
      const aligned = planned.plans.map((plan) => (inScopePlan(plan) ? askedValues[cursor++] : undefined))
      let result = planned.read(aligned)
      if (asked.length > 0 && failure !== undefined && isUnreachable(failure) && unavailable === "count") {
        result = countUnjudged(result, reasonOf(failure))
      }
      // An out-of-scope plan reads as no answer to a rule that never had to know
      // the scope. That is the engine's bookkeeping, not a finding, so the drops
      // it produced are removed. A plan the run's token ceiling skipped is a `token` drop, not
      // an unreadable one; a rule's own cap is the rule's `ceiling` drop, reported by the rule.
      const outside = new Set(planned.plans.filter((plan) => !inScopePlan(plan)).map((plan) => plan.subject))
      const drops = result.drops
        .filter((drop) => !(drop.stage === "unreadable" && outside.has(drop.subject)))
        .map((drop) =>
          drop.stage === "unreadable" && overBudgetKeys.has(drop.ruleId + "\u0000" + drop.subject)
            ? {
                ...drop,
                stage: "token" as const,
                reason: "the run's token budget was reached before this candidate",
              }
            : drop,
        )
      // The last guard, and the one that makes the invariant hold whatever a rule
      // does: a finding about a file the run is not about is not reported. A
      // fact-based rule reports an unverified finding when its answer is missing,
      // so without this an out-of-scope cluster would leak into a scoped report.
      const kept = result.diagnostics.filter((entry) => inGraphScope(scope, entry.location.file))
      plannedOutcomes.push({ rule, result: Result.succeed({ ...result, diagnostics: kept, drops }), ms })
    })

    // The plain rules are independent, and the judged ones wait on the network.
    // Running them concurrently overlaps those waits; the DecisionModel layer
    // serializes its own cache writes, so two rules finishing at once cannot
    // interleave a full write.
    const plainResults = yield* Effect.forEach(
      plainRules,
      (rule) =>
        Effect.gen(function* () {
          const ruleStarted = yield* Clock.currentTimeMillis
          // The config goes in, because a rule that enforces a layering is
          // entitled to know what the layering is.
          const result = yield* rule.run(workspace, scope, { config: options.config, nodeTypes, store: factStore }).pipe(
            Effect.map((value) => Result.succeed(value)),
            Effect.catch((error) => Effect.succeed(Result.fail(error))),
          )
          return { rule, result, ms: (yield* Clock.currentTimeMillis) - ruleStarted }
        }),
      { concurrency: policy.decision.requestConcurrency },
    )
    return { plannedOutcomes, plainResults, ruleCensus }
  })

  const { plannedOutcomes, plainResults, ruleCensus } = yield* engine.pipe(Effect.provide(atomsLayer))
  const storeReport = factStore.close()

  const results: ReadonlyArray<{
    readonly rule: { readonly id: string }
    readonly result: RuleResult
    readonly ms: number
  }> = [...plannedOutcomes, ...plainResults]
  for (const { rule, result, ms } of results) {
    if (Result.isSuccess(result)) {
      diagnostics.push(...result.success.diagnostics)
      for (const note of result.success.notes) notes.push({ ruleId: rule.id, reason: note })
      drops.push(...result.success.drops)
    } else {
      skipped.push({ ruleId: rule.id, reason: reasonOf(result.failure) })
    }
    timings.push({ phase: rule.id.replace("joggle/", ""), ms })
  }

  // What the run did not look at.
  //
  // The funnel rule applied to the one bound that had no report: every bound in
  // this program is a decision not to look at something, and a bound nobody can
  // see is indistinguishable from a bug. Discovery used to drop non-source files
  // inside its own loop, so "287 files" read as the repository rather than as a
  // fifth of it.
  if (discovery.truncated) {
    notes.push({
      ruleId: "joggle",
      reason: "the file walk hit its own limit: this run saw only part of the tree",
    })
  }
  // A plugin that did not load is reported, not logged and forgotten. A rule
  // that is silently absent makes the report look clean, which is the one
  // failure mode this program keeps having to design against.
  for (const failure of options.plugins?.failures ?? []) {
    notes.push({
      ruleId: "joggle",
      reason: "plugin " + failure.specifier + " was not loaded: " + failure.reason,
    })
  }
  // What the run extracted, before a single rule filtered it.
  //
  // This note exists because its absence made a clean report unreadable. Run
  // against a 110-file library, joggle reported "2 problems" and nothing else,
  // and there was no way to tell whether the rules had looked at a clean codebase
  // or at almost nothing. The extraction was fine -- 257 declarations -- but the
  // only counts in the report were the FILTERED ones each rule chose to mention,
  // so "11 type declaration(s)" read as the population when it was 11 of 53.
  const kinds = new Map<string, number>()
  for (const unit of workspace.units) kinds.set(unit.kind, (kinds.get(unit.kind) ?? 0) + 1)
  const exported = workspace.units.filter((unit) => unit.exported).length
  notes.push({
    ruleId: "joggle",
    reason:
      "extracted " +
      workspace.units.length +
      " declaration(s) from " +
      workspace.files.length +
      " file(s): " +
      [...kinds.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([kind, count]) => count + " " + kind)
        .join(", ") +
      "; " +
      exported +
      " exported, " +
      (workspace.units.length - exported) +
      " file-local",
  })

  if (parseCache.issues.length > 0) {
    notes.push({
      ruleId: "joggle",
      reason: "the parse cache did not decode and was ignored: " + parseCache.issues[0],
    })
  }
  // How many declarations the compiler could speak about. A trace that resolved
  // nothing is a run whose type-aware rules must stay silent, and the two look
  // identical in a report unless this says which happened.
  if (declarationFacts === undefined) {
    if (workspace.units.length > 0) {
      notes.push({
        ruleId: "joggle",
        reason:
          "no declaration types were resolved: it needs the compiler, and this run declined it (--no-tsgo)",
      })
    }
  } else {
    const cut =
      declarationFacts.truncated === 0
        ? ""
        : "; " + declarationFacts.truncated + " member list(s) were cut to the evidence budget"
    const missed =
      declarationFacts.unresolved === 0 ? "" : "; " + declarationFacts.unresolved + " had no project"
    notes.push({
      ruleId: "joggle",
      reason:
        "resolved " +
        declarationFacts.applied +
        " of " +
        workspace.units.length +
        " declaration(s) to a type (" +
        declarationFacts.from +
        ")" +
        cut +
        missed,
    })
  }
  if (options.types === "trace") {
    notes.push({
      ruleId: "joggle",
      reason: "declaration trace available (" + typesFrom + ") for the rules that read a guard's type",
    })
  }
  const parsedFromCache = workspace.parses.hits()
  const parsedAgain = workspace.parses.misses()
  if (parsedFromCache > 0 || parsedAgain > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        "parsed " +
        parsedAgain +
        " file(s) and reused " +
        parsedFromCache +
        " parse(s) from the cache",
    })
  }
  if (Result.isSuccess(storeReport)) {
    const report = storeReport.success
    notes.push({
      ruleId: "joggle",
      reason:
        "fragment store: " +
        report.state +
        "; " +
        report.reused +
        " unit(s) reused, " +
        report.walked +
        " walked, " +
        report.units +
        " stored" +
        (report.issue === undefined ? "" : "; " + report.issue),
    })
  }
  if (workspace.testDeclarations > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        workspace.testDeclarations +
        " declaration(s) in test files are compared only against each other: a factory is supposed to be repeated",
    })
  }
  if (workspace.excludedHelpers > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        workspace.excludedHelpers +
        " transpiler helper(s) were not analysed: they appear once per file by construction",
    })
  }
  if (discovery.ignored > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        "ignored by .gitignore: " +
        discovery.ignored +
        " file(s) and " +
        discovery.ignoredDirectories +
        " director" +
        (discovery.ignoredDirectories === 1 ? "y" : "ies") +
        " not analysed",
    })
  }
  if (discovery.skippedExtensions.length > 0) {
    const total = discovery.skippedExtensions.reduce((sum, entry) => sum + entry.count, 0)
    const shown = discovery.skippedExtensions.slice(0, 4).map((entry) => entry.extension + " " + entry.count)
    const rest = discovery.skippedExtensions.length - shown.length
    notes.push({
      ruleId: "joggle",
      reason:
        "not parsed: " +
        total +
        " file(s) outside the parser's extensions (" +
        shown.join(", ") +
        (rest > 0 ? ", and " + rest + " more" : "") +
        ")",
    })
  }
  if (workspace.unparsed.length > 0) {
    const example = workspace.unparsed[0]
    notes.push({
      ruleId: "joggle",
      reason:
        workspace.unparsed.length +
        " file(s) failed to parse, e.g. " +
        (example === undefined ? "" : example.path + ": " + example.reason),
    })
  }

  // The funnel, in the report rather than in a debug log.
  //
  // A rule that reports nothing is either a rule with nothing to look at or a
  // rule whose gate is too tight, and the finding count cannot tell the two
  // apart. This is what does -- and it is the only way a threshold can be tuned
  // from evidence rather than from a guess.
  notes.push(...funnelNotes(drops))

  if (options.typecheck && options.useTsgo) {
    const tsgo = yield* Tsgo
    const typeErrors = yield* tsgo.typecheck(options.cwd).pipe(Effect.orElseSucceed(() => []))
    diagnostics.push(...typecheckFindings(typeErrors))
  }

  // The config decides how loudly a rule speaks and what is excepted. Both are
  // applied here rather than inside the rules, so a rule cannot opt out of being
  // configured.
  const configured = diagnostics
    .map((entry) => ({ entry, severity: severityFor(options.config, entry.ruleId, entry.severity) }))
    .filter((item): item is { entry: Diagnostic; severity: import("./schema.ts").Severity } => item.severity !== "off")
    .map((item) => ({ ...item.entry, severity: item.severity }))
    // Scoped out by configuration: this rule is not configured to speak about
    // this file, or the repository excepts it. A finding, not a rule, is what
    // gets scoped -- and `speaksAbout` is the same predicate `calibrate` filters
    // its candidates by, so its sample is the set this command would report.
    .filter((entry) =>
      speaksAbout({ config: options.config, ruleId: entry.ruleId, path: entry.location.file }),
    )

  // One site, one move. `reversal` proves what the judged rules also report --
  // a copy, a containment -- and the same location carrying both is one thing
  // counted twice. The richer finding survives; the fact-only one is counted.
  const folded = foldSiteDuplicates(configured)
  if (folded.folded > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        folded.folded +
        " finding(s) reported a site another rule already reported with more evidence, and were folded into it" +
        // In a scoped run the fold is a ledger hazard, not just a readability note: the folded
        // finding has no identity in this run, so an accept written from a scoped run can be
        // missing exactly the identity a full run reports (and CI fails on).
        (options.changedPaths === undefined
          ? ""
          : "; a folded finding's identity is not in this run, so an accept taken from a scoped run can miss one a full run reports"),
    })
  }

  // A committed answer cache is a cache, and a cache that only grows is a repository-health
  // problem the run can see: GitHub warns above 50 MB per file and refuses above 100 MB, and
  // every clone and CI checkout pays for the bytes. Scoped accepts on a deep stack grow it
  // fastest, because each branch judges its own delta and keeps every answer.
  const cacheBytes = yield* answerStoreBytes(fs, path, options.cacheDir)
  if (cacheBytes > CACHE_WARN_BYTES) {
    const megabytes = Math.round((cacheBytes / (1024 * 1024)) * 10) / 10
    notes.push({
      ruleId: "joggle",
      reason:
        `the judgement cache at ${options.cacheDir} is ${megabytes} MB; keep it machine-local or cap what is committed (` +
        "joggle cache prune --max-bytes 4000000) — GitHub warns above 50 MB per file and every clone pays for it",
    })
  }

  // The workspace's own phases, alongside the per-rule timings. A run that says
  // "workspace 4.4s" and nothing else is a run nobody can make faster.
  timings.push(...workspace.phases)

  // The shape of the codebase, before any rule filtered it. A change that adds
  // declarations without adding concepts is the entropy this tool exists to
  // remove, and the two numbers together are the only honest way to say it.
  const names = new Map<string, Array<Unit>>()
  for (const unit of workspace.units) {
    const list = names.get(unit.name)
    if (list === undefined) names.set(unit.name, [unit])
    else list.push(unit)
  }
  let duplicated = 0
  let overloaded = 0
  for (const list of names.values()) {
    if (list.length > 1) duplicated += list.length
    const displays = new Set(
      list.map((unit) => unit.typeFacts?.display).filter((display) => display !== undefined),
    )
    if (displays.size > 1) overloaded += 1
  }
  const structure: Structure = {
    concepts: names.size,
    declarations: workspace.units.length,
    duplicated,
    overloaded,
  }

  const seen: NonNullable<Report["discovery"]> = {
    analysed: workspace.files.length,
    ignored: discovery.ignored,
    ignoredDirectories: discovery.ignoredDirectories,
    truncated: discovery.truncated,
    skippedExtensions: discovery.skippedExtensions,
  }
  // Only when asked: the list is thousands of lines, and the reason to ask is exactly "diff
  // these two trees".
  if (options.listFiles === true) {
    Object.assign(seen, { paths: workspace.files.map((file) => file.path).sort(Order.String) })
  }
  const decisionTotals: DecisionTotals = yield* decisionStats.read
  // Say how the answers were obtained. A keyed run judges live and a keyless one replays,
  // and the two can name the same site differently — which is the whole difference between
  // a developer's machine and CI at the same commit. Without this line the report looks the
  // same either way, and the difference is found by bisecting a ledger.
  if (decisionTotals.calls > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        decisionTotals.calls +
        " judgement(s) were asked of the model in this run: a key was present, so this run judged for itself. A run without the key replays the committed answers, and judged identities are not always the unverified ones — compare this report with CI's before treating a difference as a code change.",
    })
  } else if (decisionTotals.replayed > 0) {
    notes.push({
      ruleId: "joggle",
      reason:
        decisionTotals.replayed +
        " judgement(s) were replayed from a cache — the committed ledger and this machine's wire cache — and no model was called. A cold CI run has neither, so it judges nothing and names the same sites differently",
    })
  }
  const elapsedMs = (yield* Clock.currentTimeMillis) - started
  const report: Report = {
    diagnostics: rankDiagnostics(folded.diagnostics),
    files: workspace.files.length,
    rules: effective.length,
    structure,
    discovery: seen,
    skipped,
    notes,
    drops,
    census: ruleCensus,
    unjudged: ruleCensus.reduce((sum, rule) => sum + rule.unjudged, 0),
    timings,
    decision: decisionTotals,
    elapsedMs,
    replayed: false,
  }

  // Stored before the baseline filter, so a later replay reproduces the whole
  // run and the baseline is applied to it again rather than baked in.
  // A scoped run is not a full run, so it must not become the baseline that the
  // next full run is compared against.
  if (!options.changed && options.changedPaths === undefined) {
    yield* writeStored(fs, path, runCache, {
      version: VERSION,
      manifest,
      sources: workspace.files.map((file) => ({
        path: file.path,
        hash: hashOf.get(file.path) ?? "",
        exports: [...(exportsOf(workspace).get(file.path) ?? [])].sort(Order.String),
      })),
      diagnostics: report.diagnostics,
      files: report.files,
      rules: report.rules,
      structure: report.structure,
      skipped: report.skipped,
      notes: report.notes,
      drops: report.drops,
      census: report.census ?? [],
      unjudged: report.unjudged ?? 0,
      decision: decisionTotals,
      elapsedMs,
    })
  }

  return yield* finish(report)
})
