import { Effect, Order, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { containmentPairs, exactGroups, fieldGroups } from "./candidates.ts"
import { canonical } from "./canonical.ts"
import { policy } from "./policy.ts"
import { everyFile } from "./rule.ts"
import { reversalClassSupport, type SupportedFor } from "./rules/reversal.ts"
import { singlePathCandidates } from "./rules/single-path.ts"
import { shortHash } from "./state.ts"
import { unitFields, type Unit, type Workspace } from "./workspace.ts"

/*
 * The natural-candidate census: what a real repository offers a rule BEFORE any
 * question is asked.
 *
 * The synthetic corpus answers "can a head learn this question?". This answers a
 * cheaper question first: is there anything in a real tree to label? A class here
 * is a GENERATOR stage -- the code that produced the candidate -- and never a
 * label. Nothing in this file calls a model, writes a label, or runs repository
 * code: the workspace loader parses, the generators join declarations, and the
 * reports are counts.
 *
 * The rule's own judgement budget is deliberately NOT applied. A budget is a
 * bound on how many questions one run may ask, not on how many candidates the
 * repository yields, and a census that reported the budget would measure the cap
 * instead of the supply.
 */

/* -------------------------------------------------------------------------- */
/* What one candidate is                                                       */
/* -------------------------------------------------------------------------- */

/** One candidate a generator produced, before the repository is attached. */
export interface CandidateSeed {
  /** The generator stage: `exact`, `contained`, `groups`, `sites`. Not a label. */
  readonly className: string
  /** How the rule names this site, for a stable id and a readable subject. */
  readonly subject: string
  /**
   * The structural content the candidate is about, with repository paths left
   * out. Its hash is what makes two candidates the same candidate across repos,
   * so a path in here would make every cross-repo duplicate share zero.
   */
  readonly primary: Schema.Json
  /** The atoms the rule's own question is built from. */
  readonly state: Schema.Json
}

/**
 * One generator class, mapped to the rule stage that consumes it.
 *
 * The type is deliberately wider than reversal's: each generator declares its
 * own class names, and the split must still be computed from a mapping rather
 * than from a name the census happened to see.
 */
export interface ClassSupport {
  readonly className: string
  /** The rule stage, named in the rule's own vocabulary. */
  readonly stage: string
  readonly supportedFor: SupportedFor
  readonly decisionId: string | null
  readonly requires: ReadonlyArray<ReadonlyArray<string>>
}

/** The generator for one rule, and the stages it can attribute a candidate to. */
export interface NaturalGenerator {
  readonly ruleId: string
  /** Every stage, including the ones that produced nothing this run. */
  readonly classNames: ReadonlyArray<string>
  /** The class-to-stage table this generator's split is computed from. */
  readonly classSupport: ReadonlyArray<ClassSupport>
  readonly candidates: (workspace: Workspace) => ReadonlyArray<CandidateSeed>
}

/* -------------------------------------------------------------------------- */
/* joggle/reversal                                                             */
/* -------------------------------------------------------------------------- */

const siteKey = (unit: Unit): string =>
  unit.file + "\u0000" + unit.name + "\u0000" + String(unit.start)

const sortedFields = (unit: Unit): ReadonlyArray<string> =>
  [...unitFields(unit)].sort(Order.String)

const declarationOf = (unit: Unit): Schema.Json => ({
  name: unit.name,
  file: unit.file,
  line: unit.location.line,
})

/**
 * The three generator stages `joggle/reversal` walks, reproduced as a census.
 *
 * It is the same cascade the rule runs -- exact copies first, containment of a
 * named part second, unnamed field groups third, each stage excluding what the
 * earlier ones consumed -- but it stops before the questions. The contract and
 * combine stages ask nothing, so their `state` mirrors the staged input the
 * later question carries rather than an atom no plan ever built.
 */
const reversalCandidates = (workspace: Workspace): ReadonlyArray<CandidateSeed> => {
  const consumed = new Set<string>()
  const seeds: Array<CandidateSeed> = []

  const copies = exactGroups({
    units: workspace.units,
    kinds: ["shape"],
    minTokens: policy.reversal.minTokens,
    distinctFiles: true,
    separateTests: true,
    scope: everyFile,
  })
  for (const group of copies) {
    const ordered = [...group.members].sort(
      (left, right) =>
        left.file.localeCompare(right.file) || left.name.localeCompare(right.name),
    )
    const first = ordered[0]
    if (first === undefined) continue
    for (const unit of group.members) consumed.add(siteKey(unit))
    seeds.push({
      className: "exact",
      subject: ordered.map((unit) => unit.file + "#" + unit.name).join(", "),
      primary: {
        kind: first.kind,
        normalizedHash: first.normalizedHash,
        typeSignature: first.typeSignature,
      },
      state: {
        stage: "contract",
        earlier: [],
        panel: {
          kind: first.kind,
          declarations: ordered.map(declarationOf),
        },
      },
    })
  }

  const combineOutcomes = new Map<string, { readonly stage: string; readonly outcome: string }>()
  const contained = containmentPairs({
    units: workspace.units,
    kinds: ["interface", "type"],
    minFields: policy.composeTypes.minFields,
    maxTypes: policy.composeTypes.maxTypes,
    scope: everyFile,
  }).filter((pair) => !consumed.has(siteKey(pair.whole)))
  for (const pair of contained) {
    combineOutcomes.set(siteKey(pair.whole), { stage: "combine", outcome: "contained" })
    consumed.add(siteKey(pair.whole))
    seeds.push({
      className: "contained",
      subject:
        pair.whole.file +
        "#" +
        pair.whole.name +
        " ⊃ " +
        pair.part.file +
        "#" +
        pair.part.name,
      primary: {
        whole: sortedFields(pair.whole),
        part: sortedFields(pair.part),
        added: pair.added,
      },
      state: {
        stage: "combine",
        earlier: [{ stage: "contract", outcome: "none" }],
        panel: {
          whole: pair.whole.name,
          part: pair.part.name,
          added: pair.added,
          wholeFields: sortedFields(pair.whole),
          partFields: sortedFields(pair.part),
        },
      },
    })
  }

  const groups = fieldGroups({
    units: workspace.units.filter(
      (unit) => unit.kind === "interface" || unit.kind === "type",
    ),
    minFields: policy.nameThePrimitive.minFields,
    minOccurrences: policy.nameThePrimitive.minOccurrences,
    scope: everyFile,
  }).filter((entry) => entry.units.some((unit) => !consumed.has(siteKey(unit))))
  for (const entry of groups) {
    const first = entry.units.find((unit) => !consumed.has(siteKey(unit))) ?? entry.units[0]
    if (first === undefined) continue
    const earlier = [
      { stage: "contract", outcome: "none" },
      combineOutcomes.get(siteKey(first)) ?? { stage: "combine", outcome: "not_applicable" },
    ]
    seeds.push({
      className: "groups",
      subject: "field group { " + entry.fields.join(", ") + " }",
      primary: { fields: entry.fields },
      // The same atom the rule's expand question is built from.
      state: {
        stage: "expand",
        earlier,
        panel: {
          fields: entry.fields,
          occurrences: entry.units.length,
          declarations: entry.units.slice(0, 6).map((unit) => unit.name),
          fieldTypes: entry.fields.map((field) => ({
            field,
            types: [
              ...new Set(
                entry.units
                  .map((unit) => {
                    const member = unit.typeFacts?.members.find((item) => item.name === field)
                    return member === undefined ? unit.fieldTypes.get(field) : member.type
                  })
                  .filter((type): type is string => type !== undefined),
              ),
            ].slice(0, 4),
          })),
        },
      },
    })
  }

  return seeds
}

/** The generators that ship a natural census. */
const GENERATORS: ReadonlyArray<NaturalGenerator> = [
  {
    ruleId: "joggle/reversal",
    classNames: reversalClassSupport.map((support) => support.className),
    classSupport: reversalClassSupport,
    candidates: reversalCandidates,
  },
  {
    ruleId: "joggle/single-path",
    classNames: ["sites"],
    classSupport: [
      {
        className: "sites",
        stage: "verdict",
        supportedFor: "expand",
        decisionId: "verdict",
        requires: [["site"], ["helpers"]],
      },
    ],
    candidates: (workspace) => {
      const textOf = new Map(workspace.files.map((file) => [file.path, file.text]))
      return singlePathCandidates({ workspace, scope: everyFile }).map((candidate) => {
        const text = textOf.get(candidate.file) ?? ""
        const source = text.slice(
          candidate.site.start,
          Math.min(candidate.site.end, candidate.site.start + 160),
        )
        return {
          className: "sites",
          subject:
            candidate.unit.name +
            " (" +
            candidate.file +
            ":" +
            String(candidate.site.start) +
            ")",
          primary: { source, refs: candidate.site.refs },
          state: {
            site: {
              unit: candidate.unit.name,
              file: candidate.file,
              refs: candidate.site.refs,
              source,
            },
            helpers: candidate.helpers.map((helper) => ({
              name: helper.name,
              file: helper.file,
              body: helper.body,
            })),
          },
        }
      })
    },
  },
]

/** The rules a natural census can run. */
export const naturalRuleIds: ReadonlyArray<string> = GENERATORS.map((generator) => generator.ruleId)

/**
 * The generator for a rule, or the sentence that says none ships.
 *
 * @param ruleId - The rule whose natural candidates to census.
 * @returns the generator, when one is registered.
 */
export const naturalGenerator = (ruleId: string): NaturalGenerator | undefined =>
  GENERATORS.find((generator) => generator.ruleId === ruleId)

/* -------------------------------------------------------------------------- */
/* Rows and reports                                                            */
/* -------------------------------------------------------------------------- */

/** One line of `candidates.jsonl`: a candidate and where it came from. */
export interface NaturalCandidate {
  readonly candidateId: string
  readonly ruleId: string
  readonly repo: string
  readonly org: string
  readonly commit: string
  readonly group: string
  readonly className: string
  readonly state: Schema.Json
}

/** A candidate with the two derived fields the reports need but no line carries. */
interface MeasuredCandidate extends NaturalCandidate {
  readonly structuralHash: string
}

/** One repository the census analysed. */
export interface NaturalRepoInput {
  /** The checkout path, as it was named on the command line. */
  readonly path: string
  /** The repo name, which is also the grouping key. */
  readonly group: string
  readonly org: string
  readonly commit: string
  readonly workspace: Workspace
}

/**
 * The three buckets a candidate count is split into.
 *
 * `decidable` is exact + contained: the stages whose answer is a fact the run
 * already computed. `judgement` is the expand stage: the only count that can
 * yield labels. `unreachable` is a candidate whose class the mapping does not
 * know, or whose state lacks a fact its stage needs. A class is never counted as
 * yield just because its generator ran.
 */
export interface ClassSplit {
  readonly decidable: number
  readonly judgement: number
  readonly unreachable: number
  /** What each count feeds. `unreachable` feeds nothing, so its value is null. */
  readonly supportedFor: Readonly<
    Record<"decidable" | "judgement" | "unreachable", SupportedFor | null>
  >
}

/** A JSON object, as a schema so the fact check is parsed rather than typeof'd. */
const JsonObject = Schema.Record(Schema.String, Schema.Json)

/** True when a candidate's state carries every fact its stage declares. */
const hasFacts = (
  state: Schema.Json,
  requires: ReadonlyArray<ReadonlyArray<string>>,
): boolean => {
  for (const path of requires) {
    let current: Schema.Json | undefined = state
    for (const key of path) {
      if (!Schema.is(JsonObject)(current)) return false
      current = current[key]
    }
    if (current === undefined) return false
  }
  return true
}

/**
 * The stage mapping for one candidate, or undefined when it is unreachable.
 *
 * The mapping is the rule's own (`reversalClassSupport`), not a table per repo:
 * a repository cannot change which stage consumes a class, and a class that is
 * missing from the mapping is unreachable rather than silently counted.
 */
export const classSupportOf = (
  candidate: { readonly className: string; readonly state: Schema.Json },
  mapping: ReadonlyArray<ClassSupport> = reversalClassSupport,
): ClassSupport | undefined => {
  const support = mapping.find((entry) => entry.className === candidate.className)
  if (support === undefined) return undefined
  return hasFacts(candidate.state, support.requires) ? support : undefined
}

/** The empty split, so every report carries the same bucket names. */
export const emptySplit = (): ClassSplit => ({
  decidable: 0,
  judgement: 0,
  unreachable: 0,
  supportedFor: { decidable: "fact", judgement: "expand", unreachable: null },
})

/**
 * Split candidates into decidable facts, judgements, and unreachable rows.
 *
 * Derived from the rule's stage map and each candidate's state -- never from a
 * repository name or a per-repo count.
 */
export const splitOf = (
  candidates: ReadonlyArray<{
    readonly className: string
    readonly state: Schema.Json
  }>,
  mapping: ReadonlyArray<ClassSupport> = reversalClassSupport,
): ClassSplit => {
  const split = emptySplit()
  let decidable = 0
  let judgement = 0
  let unreachable = 0
  for (const candidate of candidates) {
    const support = classSupportOf(candidate, mapping)
    if (support === undefined) unreachable += 1
    else if (support.supportedFor === "fact") decidable += 1
    else judgement += 1
  }
  return { ...split, decidable, judgement, unreachable }
}

const addSplit = (input: { readonly total: ClassSplit; readonly next: ClassSplit }): ClassSplit => ({
  decidable: input.total.decidable + input.next.decidable,
  judgement: input.total.judgement + input.next.judgement,
  unreachable: input.total.unreachable + input.next.unreachable,
  supportedFor: input.total.supportedFor,
})

export interface RepoCensus {
  readonly repo: string
  readonly path: string
  readonly org: string
  readonly commit: string
  readonly files: number
  readonly candidates: number
  readonly classes: Readonly<Record<string, number>>
  readonly split: ClassSplit
}

export interface OrgCensus {
  readonly org: string
  readonly repos: number
  readonly candidates: number
  readonly classes: Readonly<Record<string, number>>
  readonly split: ClassSplit
}

export interface Census {
  readonly ruleId: string
  readonly repos: ReadonlyArray<RepoCensus>
  readonly orgs: ReadonlyArray<OrgCensus>
  readonly candidates: number
  /** The pooled buckets: the same mapping, summed over every repo. */
  readonly split: ClassSplit
  /** The class-to-decision table the split was computed from. */
  readonly classSupport: ReadonlyArray<ClassSupport>
}

export interface EffectiveGroups {
  /** The threshold: two candidates are one cluster when the hash is equal. */
  readonly threshold: "structuralHash"
  /** Distinct structural hashes over every candidate, across every repo. */
  readonly clusters: number
  /**
   * `1 + (1 - crossRepoDuplicateSharePooled)`, the crude alternative the ticket
   * asks for. It is a sanity number, not a measurement: it never exceeds 2 and
   * says nothing about a repo that duplicates itself.
   */
  readonly crudeAlternative: number
  readonly crudeFormula: "1 + (1 - crossRepoDuplicateSharePooled)"
}

export interface Feasibility {
  readonly ruleId: string
  readonly repos: number
  readonly orgs: number
  readonly candidates: number
  /** Candidates pooled per generator class, across every repo. */
  readonly pooledPerClass: Readonly<Record<string, number>>
  /** The same counts, split by the stage they feed. */
  readonly split: ClassSplit
  /** The class-to-decision table the split was computed from. */
  readonly classSupport: ReadonlyArray<ClassSupport>
  /** Per repo, the share of its candidates whose hash occurs in another repo. */
  readonly crossRepoDuplicateShare: Readonly<Record<string, number>>
  /** The same share over the pooled set rather than repo by repo. */
  readonly crossRepoDuplicateSharePooled: number
  readonly effectiveGroups: EffectiveGroups
  readonly support: "unknown" | "pilot" | "sufficient"
  readonly note: string
}

export interface CensusArtifacts {
  readonly candidates: ReadonlyArray<NaturalCandidate>
  readonly census: Census
  readonly feasibility: Feasibility
}

const rounded = (value: number): number => Math.round(value * 1_000_000) / 1_000_000

const zeroCounts = (classNames: ReadonlyArray<string>): Map<string, number> =>
  new Map(classNames.map((name) => [name, 0]))

/** One report that could not be built because no generator ships for the rule. */
export class CensusError extends Schema.TaggedError<
  CensusError,
  { readonly brand: unique symbol }
>()("joggle/CensusError", { ruleId: Schema.String, detail: Schema.String }) {}

const countsObject = (counts: ReadonlyMap<string, number>) => {
  const out: Record<string, number> = {}
  for (const name of [...counts.keys()].sort((left, right) => left.localeCompare(right))) {
    out[name] = counts.get(name) ?? 0
  }
  return out
}

/**
 * Build the candidate lines and both reports from already-loaded workspaces.
 *
 * Pure over its input: no git, no filesystem, no clock, no model. The command
 * reads the checkouts and the commit ids; the test hands it fixtures. That is
 * what makes the cross-repo arithmetic deterministic and testable.
 *
 * @param input.ruleId - The rule whose generator runs.
 * @param input.repos - The checkouts, in the order the caller named them.
 * @returns the emitted candidates, the census and the feasibility report.
 */
export const censusOf = (input: {
  readonly ruleId: string
  readonly repos: ReadonlyArray<NaturalRepoInput>
}): CensusArtifacts => {
  const generator = naturalGenerator(input.ruleId)
  if (generator === undefined) {
    throw new CensusError({
      ruleId: input.ruleId,
      detail:
        "no natural generator for " +
        input.ruleId +
        "; " +
        naturalRuleIds.join(", ") +
        " ship",
    })
  }

  const measured: Array<MeasuredCandidate> = []
  const repoRows: Array<RepoCensus> = []
  const orgClasses = new Map<
    string,
    { repos: number; candidates: number; classes: Map<string, number>; split: ClassSplit }
  >()

  for (const repo of input.repos) {
    const counts = zeroCounts(generator.classNames)
    const seeds = generator.candidates(repo.workspace)
    const split = splitOf(seeds, generator.classSupport)
    for (const seed of seeds) {
      counts.set(seed.className, (counts.get(seed.className) ?? 0) + 1)
      measured.push({
        candidateId:
          "c" +
          shortHash(
            canonical({
              ruleId: input.ruleId,
              group: repo.group,
              className: seed.className,
              subject: seed.subject,
            }),
          ),
        ruleId: input.ruleId,
        repo: repo.path,
        org: repo.org,
        commit: repo.commit,
        group: repo.group,
        className: seed.className,
        state: seed.state,
        structuralHash: shortHash(canonical(seed.primary)),
      })
    }
    repoRows.push({
      repo: repo.group,
      path: repo.path,
      org: repo.org,
      commit: repo.commit,
      files: repo.workspace.files.length,
      candidates: seeds.length,
      classes: countsObject(counts),
      split,
    })
    const org = orgClasses.get(repo.org) ?? {
      repos: 0,
      candidates: 0,
      classes: zeroCounts(generator.classNames),
      split: emptySplit(),
    }
    org.repos += 1
    org.candidates += seeds.length
    org.split = addSplit({ total: org.split, next: split })
    for (const [name, value] of counts) org.classes.set(name, (org.classes.get(name) ?? 0) + value)
    orgClasses.set(repo.org, org)
  }

  const orgRows: Array<OrgCensus> = [...orgClasses.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([org, value]) => ({
      org,
      repos: value.repos,
      candidates: value.candidates,
      classes: countsObject(value.classes),
      split: value.split,
    }))

  const repoHashes = new Map<string, Set<string>>()
  for (const candidate of measured) {
    const hashes = repoHashes.get(candidate.group) ?? new Set<string>()
    hashes.add(candidate.structuralHash)
    repoHashes.set(candidate.group, hashes)
  }
  const otherHashes = (group: string): Set<string> => {
    const out = new Set<string>()
    for (const [other, hashes] of repoHashes) {
      if (other === group) continue
      for (const hash of hashes) out.add(hash)
    }
    return out
  }

  const crossRepoDuplicateShare: Record<string, number> = {}
  let pooledDuplicates = 0
  for (const row of repoRows) {
    const own = measured.filter((candidate) => candidate.group === row.repo)
    const elsewhere = otherHashes(row.repo)
    const duplicates = own.filter((candidate) => elsewhere.has(candidate.structuralHash)).length
    pooledDuplicates += duplicates
    crossRepoDuplicateShare[row.repo] = own.length === 0 ? 0 : rounded(duplicates / own.length)
  }

  const pooled = zeroCounts(generator.classNames)
  for (const row of repoRows) {
    for (const [name, value] of Object.entries(row.classes)) {
      pooled.set(name, (pooled.get(name) ?? 0) + value)
    }
  }

  const pooledDuplicateShare =
    measured.length === 0 ? 0 : rounded(pooledDuplicates / measured.length)
  const clusters = new Set(measured.map((candidate) => candidate.structuralHash)).size

  return {
    candidates: measured.map(({ structuralHash: _structuralHash, ...candidate }) => candidate),
    census: {
      ruleId: input.ruleId,
      repos: repoRows,
      orgs: orgRows,
      candidates: measured.length,
      split: splitOf(measured, generator.classSupport),
      classSupport: generator.classSupport,
    },
    feasibility: {
      ruleId: input.ruleId,
      repos: repoRows.length,
      orgs: orgRows.length,
      candidates: measured.length,
      pooledPerClass: countsObject(pooled),
      split: splitOf(measured, generator.classSupport),
      classSupport: generator.classSupport,
      crossRepoDuplicateShare,
      crossRepoDuplicateSharePooled: pooledDuplicateShare,
      effectiveGroups: {
        threshold: "structuralHash",
        clusters,
        crudeAlternative: rounded(1 + (1 - pooledDuplicateShare)),
        crudeFormula: "1 + (1 - crossRepoDuplicateSharePooled)",
      },
      support: "unknown",
      note:
        "Labels do not exist yet: this census counts unlabelled candidates, so support is unknown by construction. " +
        "A class is the generator stage that produced a candidate, not a label; pooledPerClass is therefore a yield, " +
        "not evidence that the >=30-items-per-label bar is met. split derives the buckets from the rule's own stage map " +
        "(exact + contained are decidable facts; groups is the expand judgement; a class outside the map or missing a fact " +
        "its stage requires is unreachable). effectiveGroups.clusters is the real count " +
        "(distinct structural hashes); effectiveGroups.crudeAlternative is the requested 1 + (1 - crossRepoDuplicateSharePooled) " +
        "sanity number and is not a cluster count.",
    },
  }
}

/** The JSONL a census writes: one candidate per line, in input order. */
export const candidatesJsonl = (candidates: ReadonlyArray<NaturalCandidate>): string =>
  candidates.length === 0
    ? ""
    : candidates.map((candidate) => JSON.stringify(candidate)).join("\n") + "\n"

/* -------------------------------------------------------------------------- */
/* Reading a checkout                                                          */
/* -------------------------------------------------------------------------- */

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string, never, ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make("git", [...args], { cwd })
      const [stdout, exitCode] = yield* Effect.all(
        [handle.stdout.pipe(Stream.decodeText(), Stream.mkString), handle.exitCode],
        { concurrency: "unbounded" },
      )
      return Number(exitCode) === 0 ? stdout.trim() : ""
    }),
  ).pipe(Effect.orElseSucceed(() => ""))

/** The commit a checkout is on, or the empty string when it is not a git tree. */
export const commitOf = (cwd: string): Effect.Effect<string, never, ChildProcessSpawner> =>
  runGit(cwd, ["rev-parse", "HEAD"])

/**
 * The org from `origin`, as `https://github.com/org/repo.git` and
 * `git@github.com:org/repo.git` both spell it.
 *
 * An empty answer means the checkout has no usable origin; the command then
 * falls back to the directory's parent name, and `--org` overrides both.
 */
export const orgOf = (cwd: string): Effect.Effect<string, never, ChildProcessSpawner> =>
  Effect.map(runGit(cwd, ["remote", "get-url", "origin"]), (remote) => {
    const ssh = /^[^@]+@[^:]+:(?<org>[^/]+)\//u.exec(remote)
    if (ssh?.groups?.["org"] !== undefined) return ssh.groups["org"]
    const url = /^[a-z]+:\/\/[^/]+\/(?<org>[^/]+)\//iu.exec(remote)
    return url?.groups?.["org"] ?? ""
  })
