import { MIN_GROUPS, MIN_ITEMS_PER_LABEL } from "./evaluate.ts"

/*
 * Gate A: does a head reproduce the teacher?
 *
 * The v2 pre-registration splits promotion into two claims. Gate A is the weak one:
 * a head that answers the way the teacher answered on natural, repository-grouped
 * questions. Gate B -- the head is *right* where the teacher may be wrong -- needs
 * human review or sandbox execution, and none of that is buildable yet. This file
 * implements Gate A only, and says so in every report: nothing here reads a corpus
 * label as truth, because a corpus label is a teacher's answer.
 *
 * Two rules carry the weight.
 *
 * 1. The prior row is mandatory. A constant head that always answers the teacher's
 *    majority label scores well on raw agreement and exactly zero on minority recall,
 *    so the majority row is computed with the same function and printed beside the
 *    head. Reading one without the other is how the prior gets promoted.
 * 2. Abstention is a miss. An unanswered item stays in its label's denominator, so a
 *    head cannot buy recall by declining; coverage is a separate column with its own
 *    floor, and a head that abstains everywhere has coverage zero.
 *
 * `insufficient_data` is a verdict, not a failure. The thin-sample rules are the
 * pre-registration's: at least five repositories, at least thirty pooled items per
 * label, and at least five items of every label in every repository. A thin fixture
 * is never written down as a clean refusal.
 */

/** Gate A's bars, from `docs/standin/preregistration/v2.json`. */
export const FIDELITY_MACRO_RECALL_FLOOR = 0.9
export const FIDELITY_MINORITY_RECALL_FLOOR = 0.7
/** The coverage floor both gates share: a pass reached by abstaining is not a pass. */
export const FIDELITY_COVERAGE_FLOOR = 0.7
export const NOUL_SIGN_AGREEMENT_FLOOR = 0.9
export const NOUL_MEAN_ABSOLUTE_DIFFERENCE_CEILING = 0.15
/** Every label needs this many items in every repository, or the split is thin. */
export const MIN_ITEMS_PER_REPO_PER_LABEL = 5

/** `pass` is the only verdict that clears the gate; `promoted` alone claims more. */
export type FidelityVerdict = "pass" | "refuse" | "insufficient_data"

/**
 * The head's answers, keyed by item id. `null`, a missing key and a non-finite
 * number all mean the head did not look: unanswered, never a zero-probability answer.
 */
export type LabelAnswers = Readonly<Record<string, string | null | undefined>>
export type NumberAnswers = Readonly<Record<string, number | null | undefined>>
/** Repository ids, keyed by item id. The gate is grouped, so every item needs one. */
export type GroupIndex = Readonly<Record<string, string>>

/** One label's line, with the support its recall rests on. */
export interface FidelityLabelRow {
  readonly label: string
  readonly support: number
  readonly answered: number
  readonly correct: number
  readonly recall: number
  /** True when this is not the teacher's majority label. */
  readonly minority: boolean
}

/**
 * The always-majority baseline, measured with the same functions as the head.
 *
 * It is a row and not a footnote: on a table where minority recall is low, the
 * constant head and the head under test can be the same numbers, and printed apart
 * a reader sees that immediately.
 */
export interface FidelityPriorRow {
  readonly label: string
  readonly macroRecallVsTeacher: number
  readonly minorityRecall: number
  readonly agreement: number
  readonly coverage: number
}

/** Whether a comparison has enough repository-grouped data to be a verdict at all. */
export interface FidelitySufficiency {
  readonly sufficient: boolean
  readonly reasons: ReadonlyArray<string>
  readonly repos: number
  readonly minPooled: number
  readonly minPerRepo: number
}

/** What one classify head did against one teacher, on natural questions. */
export interface ClassifyFidelityReport {
  readonly kind: "standin/fidelity-classify"
  readonly macroRecallVsTeacher: number
  readonly minorityRecall: number
  readonly agreement: number
  readonly perLabel: ReadonlyArray<FidelityLabelRow>
  readonly priorRow: FidelityPriorRow
  readonly coverage: number
  readonly verdict: FidelityVerdict
  /** The first failing number, or the first thin-sample reason. */
  readonly reason: string | null
  readonly failures: ReadonlyArray<string>
  readonly majorityLabel: string
  readonly support: number
  readonly groups: number
  readonly sufficiency: FidelitySufficiency
}

/** What one Noul head did against one teacher, at the rule threshold. */
export interface NoulFidelityReport {
  readonly kind: "standin/fidelity-noul"
  readonly signAgreement: number
  readonly meanAbsoluteDifference: number
  readonly coverage: number
  readonly verdict: FidelityVerdict
  readonly reason: string | null
  readonly failures: ReadonlyArray<string>
  readonly threshold: number
  /** The teacher's base rate, which is where an abstention is scored. */
  readonly baseRate: number
  readonly support: number
  readonly groups: number
  readonly sufficiency: FidelitySufficiency
}

/** Twelve places, so a ratio persists as 0.5 and not 0.49999999999999994. */
const round = (value: number): number => Math.round(value * 1e12) / 1e12

const fixed = (value: number): string => value.toFixed(2)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

interface Paired<Value> {
  readonly group: string
  readonly head: Value | null
  readonly teacher: Value
}

/**
 * Pair the two sides by item id, and refuse a pairing whose repositories do not match.
 *
 * The id is the unit of pairing; the repository is the unit of independence. A head
 * that answered one repository and not another has not abstained on a question, it has
 * answered a different table, and comparing the two would be a split bug wearing a
 * score. A missing id inside a repository the head did answer is an abstention, which
 * the coverage column charges for.
 */
const pair = <Value>({
  head,
  teacher,
  groups,
}: {
  readonly head: Readonly<Record<string, Value | null | undefined>>
  readonly teacher: Readonly<Record<string, Value>>
  readonly groups: GroupIndex
}): ReadonlyArray<Paired<Value>> => {
  const groupOf = (id: string): string => {
    const group = groups[id]
    if (group === undefined) {
      throw new Error("fidelity needs a group for item " + id)
    }
    return group
  }

  const teacherIds = Object.keys(teacher)
  const teacherGroups = new Set<string>()
  for (const id of teacherIds) teacherGroups.add(groupOf(id))

  const headIds = Object.keys(head)
  const headGroups = new Set<string>()
  for (const id of headIds) {
    const group = groupOf(id)
    if (!Object.hasOwn(teacher, id)) {
      throw new Error(
        "fidelity cannot compare: the head answers " + id + " and the teacher does not",
      )
    }
    headGroups.add(group)
  }

  const missing = [...teacherGroups].filter((group) => !headGroups.has(group)).sort()
  if (missing.length > 0) {
    throw new Error(
      "fidelity cannot compare: group(s) " +
        missing.join(", ") +
        " appear in the teacher and not the head",
    )
  }

  return teacherIds.sort().map((id) => ({
    group: groupOf(id),
    head: head[id] ?? null,
    teacher: teacher[id] as Value,
  }))
}

/** Labels in descending support, ties broken by name so two runs order the same. */
const majorityLabelOf = (labels: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return (
    [...counts.entries()].sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    )[0]?.[0] ?? ""
  )
}

/**
 * The thin-sample rules the pre-registration names, in one place.
 *
 * Two of them are about volume, and one is about shape: a repository that is missing a
 * label entirely cannot support a grouped claim about that label, even when the pooled
 * count is comfortable. Repositories and labels are sorted, so two runs over one
 * artifact name the same reasons in the same order.
 */
export const fidelitySufficiency = ({
  labels,
  groups,
  minRepos = MIN_GROUPS,
  minPooled = MIN_ITEMS_PER_LABEL,
  minPerRepo = MIN_ITEMS_PER_REPO_PER_LABEL,
}: {
  readonly labels: ReadonlyArray<string>
  readonly groups: ReadonlyArray<string>
  readonly minRepos?: number
  readonly minPooled?: number
  readonly minPerRepo?: number
}): FidelitySufficiency => {
  const pooled = new Map<string, number>()
  const perRepo = new Map<string, Map<string, number>>()
  const repoSet = new Set<string>()
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index]
    const group = groups[index]
    if (label === undefined || group === undefined) continue
    repoSet.add(group)
    pooled.set(label, (pooled.get(label) ?? 0) + 1)
    const row = perRepo.get(label) ?? new Map<string, number>()
    row.set(group, (row.get(group) ?? 0) + 1)
    perRepo.set(label, row)
  }

  const repoOrder = [...repoSet].sort((left, right) => left.localeCompare(right))
  const labelOrder = [...pooled.keys()].sort((left, right) => left.localeCompare(right))
  const reasons: Array<string> = []
  if (repoOrder.length < minRepos) {
    reasons.push(String(repoOrder.length) + " repositories (< " + String(minRepos) + ")")
  }
  let minSupport = Number.POSITIVE_INFINITY
  let minPerRepoSeen = Number.POSITIVE_INFINITY
  for (const label of labelOrder) {
    const count = pooled.get(label) ?? 0
    minSupport = Math.min(minSupport, count)
    if (count < minPooled) {
      reasons.push(
        "label " + label + " has " + String(count) + " pooled items (< " + String(minPooled) + ")",
      )
    }
    const row = perRepo.get(label) ?? new Map<string, number>()
    for (const group of repoOrder) {
      const seen = row.get(group) ?? 0
      minPerRepoSeen = Math.min(minPerRepoSeen, seen)
      if (seen === 0) {
        reasons.push("repo " + group + " has no label " + label)
      } else if (seen < minPerRepo) {
        reasons.push(
          "label " +
            label +
            " has " +
            String(seen) +
            " items in " +
            group +
            " (< " +
            String(minPerRepo) +
            ")",
        )
      }
    }
  }

  return {
    sufficient: reasons.length === 0,
    reasons,
    repos: repoOrder.length,
    minPooled: Number.isFinite(minSupport) ? minSupport : 0,
    minPerRepo: Number.isFinite(minPerRepoSeen) ? minPerRepoSeen : 0,
  }
}

interface Tally {
  readonly macroRecallVsTeacher: number
  readonly minorityRecall: number
  readonly agreement: number
  readonly coverage: number
  readonly perLabel: ReadonlyArray<FidelityLabelRow>
}

/**
 * Score predictions against the teacher, with an unanswered item counted wrong.
 *
 * The teacher is the truth here, and only here: Gate A asks whether the head agrees
 * with the teacher, not whether the teacher is right.
 */
const tally = (
  rows: ReadonlyArray<{ readonly teacher: string; readonly head: string | null }>,
  majority: string,
): Tally => {
  const stats = new Map<string, { support: number; answered: number; correct: number }>()
  let answered = 0
  let correct = 0
  for (const row of rows) {
    const entry = stats.get(row.teacher) ?? { support: 0, answered: 0, correct: 0 }
    entry.support += 1
    if (row.head !== null) {
      entry.answered += 1
      answered += 1
      if (row.head === row.teacher) {
        entry.correct += 1
        correct += 1
      }
    }
    stats.set(row.teacher, entry)
  }

  const perLabel: Array<FidelityLabelRow> = [...stats.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([label, entry]) => ({
      label,
      support: entry.support,
      answered: entry.answered,
      correct: entry.correct,
      recall: entry.support === 0 ? 0 : round(entry.correct / entry.support),
      minority: label !== majority,
    }))

  let minoritySupport = 0
  let minorityCorrect = 0
  let recallSum = 0
  for (const row of perLabel) {
    recallSum += row.support === 0 ? 0 : row.correct / row.support
    if (row.minority) {
      minoritySupport += row.support
      minorityCorrect += row.correct
    }
  }

  const total = rows.length
  return {
    macroRecallVsTeacher: perLabel.length === 0 ? 0 : round(recallSum / perLabel.length),
    // Pooled over minority items, not macro-averaged over minority labels: one
    // tiny label answered perfectly must not pay for a large label answered badly.
    minorityRecall: minoritySupport === 0 ? 0 : round(minorityCorrect / minoritySupport),
    agreement: total === 0 ? 0 : round(correct / total),
    coverage: total === 0 ? 0 : round(answered / total),
    perLabel,
  }
}

interface Judgement {
  readonly verdict: "pass" | "refuse"
  readonly reason: string | null
  readonly failures: ReadonlyArray<string>
}

/** Evaluate the bars in order, and name the first number that misses. */
const judge = (
  checks: ReadonlyArray<{ readonly ok: boolean; readonly failure: string }>,
): Judgement => {
  const failures = checks.filter((check) => !check.ok).map((check) => check.failure)
  return {
    verdict: failures.length === 0 ? "pass" : "refuse",
    reason: failures[0] ?? null,
    failures,
  }
}

/**
 * Gate A for a label head: macro recall against the teacher, minority recall, and the
 * prior row beside both.
 *
 * The minority column is the one that stops a constant head. Macro recall alone does
 * not: a constant head keeps the majority label's recall at 1.0 and takes the average,
 * so on a two-label table it scores 0.50 and on a skewed one it can look like 0.90
 * agreement. Minority recall is restricted to the items the teacher did *not* put in
 * its majority label, and a constant head scores zero there by construction.
 */
export const classifyFidelity = ({
  head,
  teacher,
  groups,
}: {
  readonly head: LabelAnswers
  readonly teacher: Readonly<Record<string, string>>
  readonly groups: GroupIndex
}): ClassifyFidelityReport => {
  const rows = pair({ head, teacher, groups })
  const majority = majorityLabelOf(rows.map((row) => row.teacher))
  const measured = tally(rows, majority)
  const sufficiency = fidelitySufficiency({
    labels: rows.map((row) => row.teacher),
    groups: rows.map((row) => row.group),
  })

  // The prior is measured, not asserted: same function, same rows, one prediction.
  const prior = tally(
    rows.map((row) => ({ teacher: row.teacher, head: majority })),
    majority,
  )

  const judgement = judge([
    {
      ok: measured.macroRecallVsTeacher >= FIDELITY_MACRO_RECALL_FLOOR,
      failure:
        "macro recall vs teacher " +
        fixed(measured.macroRecallVsTeacher) +
        " < " +
        fixed(FIDELITY_MACRO_RECALL_FLOOR),
    },
    {
      ok: measured.minorityRecall >= FIDELITY_MINORITY_RECALL_FLOOR,
      failure:
        "minority recall " +
        fixed(measured.minorityRecall) +
        " < " +
        fixed(FIDELITY_MINORITY_RECALL_FLOOR),
    },
    {
      ok: measured.coverage >= FIDELITY_COVERAGE_FLOOR,
      failure: "coverage " + fixed(measured.coverage) + " < " + fixed(FIDELITY_COVERAGE_FLOOR),
    },
  ])

  const thin = !sufficiency.sufficient
  return {
    kind: "standin/fidelity-classify",
    macroRecallVsTeacher: measured.macroRecallVsTeacher,
    minorityRecall: measured.minorityRecall,
    agreement: measured.agreement,
    perLabel: measured.perLabel,
    priorRow: {
      label: majority,
      macroRecallVsTeacher: prior.macroRecallVsTeacher,
      minorityRecall: prior.minorityRecall,
      agreement: prior.agreement,
      coverage: prior.coverage,
    },
    coverage: measured.coverage,
    verdict: thin ? "insufficient_data" : judgement.verdict,
    reason: thin ? (sufficiency.reasons[0] ?? null) : judgement.reason,
    failures: thin ? sufficiency.reasons : judgement.failures,
    majorityLabel: majority,
    support: rows.length,
    groups: new Set(rows.map((row) => row.group)).size,
    sufficiency,
  }
}

/** The two sides of a Noul comparison, at the rule threshold. */
export interface NoulFidelityInput {
  readonly head: NumberAnswers
  readonly teacher: Readonly<Record<string, number>>
  readonly groups: GroupIndex
  readonly threshold: number
}

/**
 * Gate A for a Noul head: sign agreement at the rule threshold, and mean absolute
 * difference from the teacher's probability.
 *
 * An abstention is scored at the teacher's *base rate*, never at zero and never at the
 * threshold: zero would look like a confident "below" and the threshold would look
 * like a coin flip, and neither is an answer the head gave. The base rate makes an
 * abstention carry the teacher's own prevalence and charges it to coverage, so a head
 * that declines everything has coverage zero no matter what its sign agreement is.
 */
export const noulFidelity = ({
  head,
  teacher,
  groups,
  threshold,
}: NoulFidelityInput): NoulFidelityReport => {
  const rows = pair({ head, teacher, groups })
  const total = rows.length
  const baseRate = total === 0 ? 0 : round(rows.reduce((sum, row) => sum + row.teacher, 0) / total)

  let answered = 0
  let signMatches = 0
  let absoluteSum = 0
  for (const row of rows) {
    const answeredValue = row.head !== null && isFiniteNumber(row.head) ? row.head : undefined
    if (answeredValue !== undefined) answered += 1
    const imputed = answeredValue ?? baseRate
    // Two signs, named, so the comparison is not two `>=` sharing an `===`.
    const headSign = imputed >= threshold
    const teacherSign = row.teacher >= threshold
    if (headSign === teacherSign) signMatches += 1
    absoluteSum += Math.abs(imputed - row.teacher)
  }

  const signAgreement = total === 0 ? 0 : round(signMatches / total)
  const meanAbsoluteDifference = total === 0 ? 0 : round(absoluteSum / total)
  const coverage = total === 0 ? 0 : round(answered / total)

  const sufficiency = fidelitySufficiency({
    labels: rows.map((row) => (row.teacher >= threshold ? "at-or-above" : "below")),
    groups: rows.map((row) => row.group),
  })

  const judgement = judge([
    {
      ok: signAgreement >= NOUL_SIGN_AGREEMENT_FLOOR,
      failure: "sign agreement " + fixed(signAgreement) + " < " + fixed(NOUL_SIGN_AGREEMENT_FLOOR),
    },
    {
      ok: meanAbsoluteDifference <= NOUL_MEAN_ABSOLUTE_DIFFERENCE_CEILING,
      failure:
        "mean absolute difference " +
        fixed(meanAbsoluteDifference) +
        " > " +
        fixed(NOUL_MEAN_ABSOLUTE_DIFFERENCE_CEILING),
    },
    {
      ok: coverage >= FIDELITY_COVERAGE_FLOOR,
      failure: "coverage " + fixed(coverage) + " < " + fixed(FIDELITY_COVERAGE_FLOOR),
    },
  ])

  const thin = !sufficiency.sufficient
  return {
    kind: "standin/fidelity-noul",
    signAgreement,
    meanAbsoluteDifference,
    coverage,
    verdict: thin ? "insufficient_data" : judgement.verdict,
    reason: thin ? (sufficiency.reasons[0] ?? null) : judgement.reason,
    failures: thin ? sufficiency.reasons : judgement.failures,
    threshold,
    baseRate,
    support: total,
    groups: new Set(rows.map((row) => row.group)).size,
    sufficiency,
  }
}
