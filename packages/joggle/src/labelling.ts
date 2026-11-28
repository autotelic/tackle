import { Data, Effect, Result, Schema, SchemaIssue, SchemaParser } from "effect"
import type * as AiError from "effect/ai/AiError"
import { Decision, DecisionModel } from "effect/ai"
import { canonical } from "./canonical.ts"
import type { NaturalCandidate } from "./census.ts"
import { policy } from "./policy.ts"
import { expandDefinition, expandQuestion, type ExpandQuestion } from "./rules/reversal.ts"
import { shortHash } from "./state.ts"

/*
 * The teacher's labels, as a pilot pass writes them.
 *
 * This is deliberately NOT a training corpus and NOT a promotion. It answers the
 * expand question once per judgement candidate, records the answer beside the
 * question that produced it, and refuses to invent a label when the model could
 * not be reached. A miss is a row with `label: null` and a reason, because a
 * fabricated label is the one thing a corpus cannot recover from.
 *
 * The question and its criteria hash come from the rule (`expandQuestion`), so a
 * label can never be attributed to wording the rule no longer asks.
 */

/** What one labelled line says about the expand question. */
export type LabelQuestion = ExpandQuestion

/** The teacher that answered, and a hash of the answer it gave. */
export interface TeacherMeta {
  readonly model: string
  readonly decisionVersion: string
  /** A hash of the label and distribution; empty when the teacher was not reached. */
  readonly answerSetHash: string
}

/**
 * One line of `labelled.jsonl`.
 *
 * `repo` is the repository NAME (the census's grouping key), not the checkout
 * path: the line is committed and the path is machine-local.
 */
export interface LabelledLine {
  readonly candidateId: string
  readonly ruleId: string
  readonly repo: string
  readonly org: string
  readonly commit: string
  readonly class: "groups"
  readonly state: Schema.Json
  readonly question: LabelQuestion
  readonly label: string | null
  readonly probabilities: Readonly<Record<string, number>> | null
  readonly teacher: TeacherMeta
  readonly reason?: string
}

/** An answer, or the reason the question could not be answered. */
export type LabelOutcome = Data.TaggedEnum<{
  Answer: { readonly answer: Decision.Answer<Decision.Any> }
  Miss: { readonly reason: string }
}>

export const LabelOutcome = Data.taggedEnum<LabelOutcome>()

interface AnswerParts {
  readonly label: string | null
  readonly probabilities: Readonly<Record<string, number>> | null
}

const answerPartsOf = (answer: Decision.Answer<Decision.Any>): AnswerParts => {
  if (!("label" in answer) || !("probabilities" in answer)) {
    return { label: null, probabilities: null }
  }
  return { label: answer.label, probabilities: answer.probabilities }
}

/**
 * One labelled row, whichever way the decision went.
 *
 * A miss carries `label: null` and `reason`; it never carries a guessed label and
 * never pretends the teacher answered. The teacher block is still emitted so a
 * reader can tell which model and question were asked when the miss happened.
 */
export const labelledLineOf = (input: {
  readonly candidate: NaturalCandidate
  readonly question: LabelQuestion
  readonly outcome: LabelOutcome
}): LabelledLine => {
  const base = {
    candidateId: input.candidate.candidateId,
    ruleId: input.candidate.ruleId,
    repo: input.candidate.group,
    org: input.candidate.org,
    commit: input.candidate.commit,
    class: "groups" as const,
    state: input.candidate.state,
    question: input.question,
  }
  if (LabelOutcome.$is("Miss")(input.outcome)) {
    return {
      ...base,
      label: null,
      probabilities: null,
      teacher: {
        model: policy.model,
        decisionVersion: policy.decisionVersion,
        answerSetHash: "",
      },
      reason: input.outcome.reason,
    }
  }
  const parts = answerPartsOf(input.outcome.answer)
  return {
    ...base,
    label: parts.label,
    probabilities: parts.probabilities,
    teacher: {
      model: policy.model,
      decisionVersion: policy.decisionVersion,
      answerSetHash: shortHash(
        canonical({
          label: parts.label,
          probabilities: parts.probabilities,
        }),
      ),
    },
  }
}

const reasonOf = (error: AiError.AiError): string => {
  const message = error.message
  return message === undefined || message === "" ? error.reason._tag : message
}

/**
 * Answer the expand decision for every judgement candidate.
 *
 * The candidate state is decoded by the rule's own input schema, not by a copy,
 * and the decision goes through `DecisionModel.decide` so the cache, validation
 * and error handling are the ones a normal run uses. Concurrency is bounded: the
 * wire cache writes the whole response file per call, and a pilot does not need
 * to open hundreds of sockets to finish.
 */
export const teacherLabelled = (input: {
  readonly candidates: ReadonlyArray<NaturalCandidate>
}): Effect.Effect<ReadonlyArray<LabelledLine>, never, DecisionModel.DecisionModel> =>
  Effect.forEach(
    input.candidates,
    (candidate) =>
      Effect.gen(function* () {
        const decoded = SchemaParser.decodeUnknownResult(expandDefinition.input)(candidate.state)
        if (Result.isFailure(decoded)) {
          return labelledLineOf({
            candidate,
            question: expandQuestion,
            outcome: LabelOutcome.Miss({
              reason:
                "the candidate state did not decode: " +
                SchemaIssue.makeFormatterDefault()(decoded.failure),
            }),
          })
        }
        const decided = yield* Effect.result(
          DecisionModel.decide(expandDefinition, { input: decoded.success }),
        )
        const outcome: LabelOutcome = Result.isFailure(decided)
          ? LabelOutcome.Miss({ reason: reasonOf(decided.failure) })
          : LabelOutcome.Answer({ answer: decided.success.answers["expand"] })
        return labelledLineOf({ candidate, question: expandQuestion, outcome })
      }),
    { concurrency: 8 },
  )

/** The JSONL a labelling pass writes: one line per candidate, in input order. */
export const labelledJsonl = (lines: ReadonlyArray<LabelledLine>): string =>
  lines.length === 0 ? "" : lines.map((line) => JSON.stringify(line)).join("\n") + "\n"

/* -------------------------------------------------------------------------- */
/* The distribution                                                            */
/* -------------------------------------------------------------------------- */

export type Support = "pilot" | "sufficient" | "insufficient"

export interface RepoLabels {
  readonly repo: string
  readonly org: string
  readonly commit: string
  /** Every line this repo contributed, including misses. */
  readonly rows: number
  /** Rows with a label. `rows - labelled` is the miss count. */
  readonly labelled: number
  readonly misses: number
  readonly labels: Readonly<Record<string, number>>
  /** The share of this repo's labelled rows that are not the pooled majority label. */
  readonly minorityShare: number
}

export interface PooledLabels {
  readonly rows: number
  readonly labelled: number
  readonly misses: number
  readonly labels: Readonly<Record<string, number>>
  readonly minorityShare: number
  readonly majorityLabel: string | null
  readonly rarestLabel: string | null
  /** The repo contributing most rows of `rarestLabel`, ties by repo name. */
  readonly supplyingRepo: string | null
}

export interface DistributionRepo {
  readonly repo: string
  readonly org: string
  readonly commit: string
}

export interface LabelDistribution {
  readonly ruleId: string
  readonly class: "groups"
  readonly labelSet: ReadonlyArray<string>
  readonly question: LabelQuestion
  readonly repos: ReadonlyArray<RepoLabels>
  readonly pooled: PooledLabels
  readonly support: Support
  readonly note: string
}

const rounded = (value: number): number => Math.round(value * 1_000_000) / 1_000_000

const countInto = (counts: Map<string, number>, label: string): void => {
  counts.set(label, (counts.get(label) ?? 0) + 1)
}

const sortedRecord = (counts: ReadonlyMap<string, number>) => {
  const out: Record<string, number> = {}
  for (const name of [...counts.keys()].sort((left, right) => left.localeCompare(right))) {
    out[name] = counts.get(name) ?? 0
  }
  return out
}

const majorityOf = (counts: Readonly<Record<string, number>>): string | null => {
  let best: string | null = null
  let bestCount = -1
  for (const [label, count] of Object.entries(counts)) {
    if (count > bestCount || (count === bestCount && best !== null && label < best)) {
      best = label
      bestCount = count
    }
  }
  return bestCount > 0 ? best : null
}

const rarestOf = (counts: Readonly<Record<string, number>>): string | null => {
  let best: string | null = null
  let bestCount = Number.POSITIVE_INFINITY
  for (const [label, count] of Object.entries(counts)) {
    if (count <= 0) continue
    if (count < bestCount || (count === bestCount && best !== null && label < best)) {
      best = label
      bestCount = count
    }
  }
  return best
}

const supportOf = (pooled: PooledLabels, labelSet: ReadonlyArray<string>): Support => {
  if (pooled.labelled < 30) return "insufficient"
  return labelSet.every((label) => (pooled.labels[label] ?? 0) >= 30) ? "sufficient" : "pilot"
}

const noteOf = (
  repos: ReadonlyArray<RepoLabels>,
  pooled: PooledLabels,
  support: Support,
): string => {
  const repoPhrase =
    repos.length === 1 ? "this one repo" : "these " + String(repos.length) + " repos"
  const top = [...repos].sort(
    (left, right) => right.labelled - left.labelled || left.repo.localeCompare(right.repo),
  )[0]
  const topShare =
    top === undefined || pooled.labelled === 0
      ? 0
      : rounded(top.labelled / pooled.labelled)
  const supply =
    top === undefined
      ? "No repository supplied a label."
      : top.repo +
        " supplies most `groups` candidates (" +
        (topShare * 100).toFixed(1) +
        "%), so the minority labels may be one codebase's idiom."
  const verdicts = {
    sufficient: "Every label has at least 30 pooled items: the pooled count is sufficient for a split.",
    pilot:
      "At least one label has fewer than 30 pooled items: this is a pilot, and nothing here is promoted or trained.",
    insufficient:
      "Fewer than 30 pooled labelled items: the distribution is insufficient for a split, and nothing here is promoted or trained.",
  } satisfies Record<Support, string>
  const verdict = verdicts[support]
  return (
    "This distribution is a property of " +
    repoPhrase +
    ", not of joggle/reversal. " +
    supply +
    " " +
    verdict
  )
}

/**
 * Count labels per repo and pooled, and state what the count can support.
 *
 * `support` is a property of the pooled labels, never of one repository: 29 rows
 * in a fixture is `insufficient` however they are spread, and a pooled label set
 * where every label reaches 30 is `sufficient`. A repo that supplies most of the
 * rows is named in the note because a distribution that is mostly one codebase is
 * a codebase's idiom, not a language's.
 */
export const distributionOf = (input: {
  readonly lines: ReadonlyArray<LabelledLine>
  readonly labelSet: ReadonlyArray<string>
  readonly question: LabelQuestion
  /**
   * Every repo the census visited, including one that yielded no judgement
   * candidate. A repo with zero rows belongs in the distribution: leaving it out
   * would make the note claim a different number of repositories than were read.
   */
  readonly repos?: ReadonlyArray<DistributionRepo> | undefined
}): LabelDistribution => {
  const byRepo = new Map<
    string,
    { org: string; commit: string; rows: number; counts: Map<string, number> }
  >()
  for (const repo of input.repos ?? []) {
    byRepo.set(repo.repo, {
      org: repo.org,
      commit: repo.commit,
      rows: 0,
      counts: new Map<string, number>(),
    })
  }
  const pooledCounts = new Map<string, number>()
  let misses = 0

  for (const line of input.lines) {
    const entry = byRepo.get(line.repo) ?? {
      org: line.org,
      commit: line.commit,
      rows: 0,
      counts: new Map<string, number>(),
    }
    entry.rows += 1
    if (line.label === null) {
      misses += 1
    } else {
      countInto(entry.counts, line.label)
      countInto(pooledCounts, line.label)
    }
    byRepo.set(line.repo, entry)
  }

  const pooledLabels = sortedRecord(pooledCounts)
  const pooledLabelled = input.lines.length - misses
  const pooledMajority = majorityOf(pooledLabels)
  const pooledMajorityCount =
    pooledMajority === null ? 0 : (pooledLabels[pooledMajority] ?? 0)
  const pooled: PooledLabels = {
    rows: input.lines.length,
    labelled: pooledLabelled,
    misses,
    labels: pooledLabels,
    minorityShare:
      pooledLabelled === 0 ? 0 : rounded((pooledLabelled - pooledMajorityCount) / pooledLabelled),
    majorityLabel: pooledMajority,
    rarestLabel: rarestOf(pooledLabels),
    supplyingRepo: null,
  }

  const repos: Array<RepoLabels> = [...byRepo.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([repo, value]) => {
      const labels = sortedRecord(value.counts)
      const labelled = Object.values(labels).reduce((sum, count) => sum + count, 0)
      const majority = pooledMajority === null ? 0 : (labels[pooledMajority] ?? 0)
      return {
        repo,
        org: value.org,
        commit: value.commit,
        rows: value.rows,
        labelled,
        misses: value.rows - labelled,
        labels,
        minorityShare: labelled === 0 ? 0 : rounded((labelled - majority) / labelled),
      }
    })

  const rarest = pooled.rarestLabel
  const supplyingRepo =
    rarest === null
      ? null
      : ([...repos]
          .sort(
            (left, right) =>
              (right.labels[rarest] ?? 0) - (left.labels[rarest] ?? 0) ||
              left.repo.localeCompare(right.repo),
          )
          .find((repo) => (repo.labels[rarest] ?? 0) > 0)?.repo ?? null)

  const withSupplier: PooledLabels = { ...pooled, supplyingRepo }
  const support = supportOf(withSupplier, input.labelSet)
  return {
    ruleId: input.lines[0]?.ruleId ?? "joggle/reversal",
    class: "groups",
    labelSet: input.labelSet,
    question: input.question,
    repos,
    pooled: withSupplier,
    support,
    note: noteOf(repos, withSupplier, support),
  }
}

/** `distribution.json`, in the one shape the gate reads. */
export const distributionJson = (distribution: LabelDistribution): string =>
  JSON.stringify(distribution, null, 2) + "\n"
