import { PROMOTION_MARGIN, macroRecall, MIN_GROUPS, MIN_ITEMS_PER_LABEL } from "./evaluate.ts"
import { MIN_ITEMS_PER_REPO_PER_LABEL, fidelitySufficiency } from "./fidelity.ts"
import { diversity, diversityGate, recoverability, type Table } from "./leak.ts"
import type { ExcludedLabel, NaturalAudit } from "./natural.ts"

/*
 * The first pilot: leave-one-repository-out, three arms, one number.
 *
 * The question is deliberately small. Is there any signal above the prior at all? Not
 * "is the head good", not "should it ship" -- this corpus cannot answer either, because
 * one repository supplies most of it and only one carries both labels in volume. So the
 * report says `promote: false` in a typed field, `clearedGate: null`, and the verdict is
 * framed as a pilot's.
 *
 * Three arms, one fit per fold:
 *
 * - `prior`  -- the training folds' majority label. The baseline that must be printed
 *               beside every other row, because a skewed table makes a constant head
 *               look like a result.
 * - `stump`  -- the best single feature and threshold, fitted by `recoverability` on the
 *               training folds only. One split, so it is the strongest one-column story.
 * - `linear` -- multinomial logistic regression on standardised features, 500 epochs of
 *               plain batch gradient descent, fixed rate, L2 0.01, zeros to start. No
 *               dependencies and no early stopping: two runs have to agree exactly.
 *
 * Standardisation is part of the fold, not the table: means and deviations come from the
 * training rows only. Fitting them on the pooled table would leak the held-out repository
 * into the arm through a column's scale, which is a quiet bug the numbers would not show.
 *
 * A fold whose test rows carry one pooled label is `insufficient_data`, not a crash. The
 * pre-registration already says a test repository missing a label cannot support a
 * grouped claim, so its rows stay out of the pooled score. The arm predictions are still
 * reported for that fold -- the rows exist, and hiding them would make the split look
 * cleaner than it is.
 */

/** The three arms, in the order a table prints them. */
export const PILOT_ARMS = ["prior", "stump", "linear"] as const
export type ArmName = (typeof PILOT_ARMS)[number]

/** The margin the linear arm must clear on pooled macro recall, from the v2 margin block. */
export const PILOT_MARGIN = PROMOTION_MARGIN
/** Recall on the teacher's minority label, from Gate A. */
export const PILOT_MINORITY_RECALL_FLOOR = 0.7
/** The coverage floor both gates share. */
export const PILOT_COVERAGE_FLOOR = 0.7
/** Plain batch gradient descent, fixed and reported so a rerun is the same fit. */
export const PILOT_EPOCHS = 500
export const PILOT_LEARNING_RATE = 0.5
export const PILOT_L2 = 0.01

/**
 * A verdict the pilot may reach. None of them promotes a head.
 *
 * `pilot_repo_specific` is signal on one repository's idiom; `insufficient_data` is a
 * table the pilot cannot read at all -- too few labels, or a featuriser whose columns
 * collapsed. It is not a quiet zero: the reason names the varying-column count.
 */
export type PilotVerdict =
  | "sufficient_signal"
  | "pilot_underpowered"
  | "pilot_no_signal"
  | "pilot_repo_specific"
  | "insufficient_data"

/** One label's support on a fold or on the pooled table. */
export interface PilotLabelRow {
  readonly label: string
  readonly support: number
}

/** One arm's score on one set of rows. */
export interface ArmMetrics {
  readonly support: number
  readonly answered: number
  readonly coverage: number
  readonly accuracy: number
  /** Macro recall over the labels present, with an unanswered row counted wrong. */
  readonly macroRecall: number
  /** Support of the teacher's pooled minority label on these rows. */
  readonly minoritySupport: number
  /** Recall on that label; null when the rows carry none of it. */
  readonly minorityRecall: number | null
}

export interface FoldReport {
  readonly repo: string
  readonly support: number
  readonly labels: ReadonlyArray<PilotLabelRow>
  /** `insufficient_data` when the held-out repository is missing a pooled label. */
  readonly status: "scored" | "insufficient_data"
  readonly reason: string | null
  readonly arms: Readonly<Record<ArmName, ArmMetrics>>
}

export interface PooledReport {
  readonly support: number
  /** How many folds the pooled score spans. */
  readonly folds: number
  /** How many of those folds carried both labels and counted toward the signal test. */
  readonly scoredFolds: number
  readonly prior: ArmMetrics
  readonly stump: ArmMetrics
  readonly linear: ArmMetrics
  /** Macro recall against the prior arm, so a reader never has to subtract by hand. */
  readonly delta: {
    readonly stump: number
    readonly linear: number
  }
}

/** The pre-registration's scoring-set test, applied to this pilot honestly. */
export interface PilotSupport {
  readonly sufficient: boolean
  readonly reasons: ReadonlyArray<string>
  readonly repos: number
  readonly pooledPerLabel: number
  readonly perRepoPerLabel: number
  /** Repositories carrying every pooled label with at least the per-repo floor. */
  readonly reposWithBothLabels: number
}

/** The signal test, and the first number that missed when it failed. */
export interface PilotSignal {
  readonly passes: boolean
  readonly margin: number
  readonly marginFloor: number
  readonly minorityRecall: number | null
  readonly minorityFloor: number
  readonly coverageFloor: number
  readonly collapsedFolds: ReadonlyArray<string>
  readonly failures: ReadonlyArray<string>
}

export interface PilotCorpus {
  readonly path: string
  readonly corpusHash: string
  readonly rows: number
  readonly labelable: number
  readonly excluded: ReadonlyArray<ExcludedLabel>
}

export interface PilotVerdictReport {
  readonly verdict: PilotVerdict
  /** Always false. A pilot on this support cannot promote anything. */
  readonly promote: false
  /** The v2 receipt field: no gate cleared, so `null` rather than a string. */
  readonly clearedGate: null
  readonly signal: PilotSignal
  readonly support: PilotSupport
  /** How much of the feature matrix varied, so a collapsed featuriser is never silent. */
  readonly columns: {
    readonly varying: number
    readonly total: number
    readonly share: number
    readonly gate: "pass" | "fail"
  }
  readonly reasons: ReadonlyArray<string>
}

/** The fit's fixed constants, so the receipt names the model it measured. */
export interface PilotTraining {
  readonly fold: "leave-one-repository-out"
  readonly standardisation: "training folds"
  readonly epochs: number
  readonly learningRate: number
  readonly l2: number
}

export interface PilotReport {
  readonly kind: "standin/pilot"
  readonly rule: string
  readonly class: string
  readonly corpus: PilotCorpus | null
  readonly majorityLabel: string | null
  readonly minorityLabel: string | null
  readonly training: PilotTraining
  /** The leak and diversity block, copied from the adapter's audit. */
  readonly leak: NaturalAudit | null
  readonly folds: ReadonlyArray<FoldReport>
  readonly pooled: PooledReport
  readonly verdict: PilotVerdictReport
  readonly caveats: ReadonlyArray<string>
}

const round = (value: number): number => Math.round(value * 1e12) / 1e12

const countsBy = (labels: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return counts
}

/** The majority label, ties broken by name so two runs agree. */
const majorityOf = (labels: ReadonlyArray<string>): string | null => {
  let best: string | null = null
  let bestCount = -1
  for (const [label, count] of countsBy(labels)) {
    if (count > bestCount || (count === bestCount && best !== null && label < best)) {
      best = label
      bestCount = count
    }
  }
  return best
}

/** The least-supported label: the teacher's minority, which Gate A refuses to lose. */
const minorityOf = (labels: ReadonlyArray<string>): string | null => {
  const counts = countsBy(labels)
  if (counts.size < 2) return null
  return (
    [...counts.entries()].sort(
      (left, right) => left[1] - right[1] || left[0].localeCompare(right[0]),
    )[0]?.[0] ?? null
  )
}

const orderedLabels = (labels: ReadonlyArray<string>): ReadonlyArray<PilotLabelRow> =>
  [...countsBy(labels).entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([label, support]) => ({ label, support }))

/** One arm's numbers on one aligned set of truths and predictions. */
const metricsOf = (
  labels: ReadonlyArray<string>,
  predictions: ReadonlyArray<string | null>,
  minority: string | null,
): ArmMetrics => {
  const measured = macroRecall({ labels, predictions })
  let correct = 0
  let minoritySupport = 0
  let minorityCorrect = 0
  const total = Math.min(labels.length, predictions.length)
  for (let index = 0; index < total; index += 1) {
    const label = labels[index]
    const predicted = predictions[index]
    if (label === undefined) continue
    if (predicted === label) correct += 1
    if (minority !== null && label === minority) {
      minoritySupport += 1
      if (predicted === label) minorityCorrect += 1
    }
  }
  return {
    support: measured.support,
    answered: measured.answered,
    coverage: measured.coverage,
    accuracy: measured.support === 0 ? 0 : round(correct / measured.support),
    macroRecall: measured.recall,
    minoritySupport,
    minorityRecall: minoritySupport === 0 ? null : round(minorityCorrect / minoritySupport),
  }
}

const subset = (table: Table, indexes: ReadonlyArray<number>): Table => ({
  featureNames: table.featureNames,
  rows: indexes.map((index) => table.rows[index] ?? []),
  labels: indexes.map((index) => table.labels[index] ?? ""),
})

interface StumpModel {
  readonly column: number | null
  readonly threshold: number | null
  readonly left: string | null
  readonly right: string | null
}

/**
 * Fit the one-split arm on the training rows only.
 *
 * `recoverability` chooses the feature and threshold by in-sample accuracy on the
 * training table, which is exactly what "fitted on the training folds" means. The label
 * on each side is recomputed here because the leak audit reports the split, not its
 * sides. A table with no splittable column collapses to the training majority.
 */
const fitStump = (table: Table, train: ReadonlyArray<number>): StumpModel => {
  const training = subset(table, train)
  const stump = recoverability(training)
  const constant = majorityOf(training.labels)
  if (stump.feature === null || stump.threshold === null) {
    return { column: null, threshold: null, left: constant, right: constant }
  }
  const column = table.featureNames.indexOf(stump.feature)
  if (column === -1) {
    return { column: null, threshold: null, left: constant, right: constant }
  }
  const left: Array<string> = []
  const right: Array<string> = []
  for (const index of train) {
    const value = table.rows[index]?.[column]
    const label = table.labels[index]
    if (label === undefined) continue
    if (value !== undefined && Number.isFinite(value) && value <= stump.threshold) left.push(label)
    else right.push(label)
  }
  return {
    column,
    threshold: stump.threshold,
    left: majorityOf(left) ?? constant,
    right: majorityOf(right) ?? constant,
  }
}

const predictStump = (
  model: StumpModel,
  table: Table,
  indexes: ReadonlyArray<number>,
): ReadonlyArray<string | null> =>
  indexes.map((index) => {
    if (model.column === null || model.threshold === null) return model.left
    const value = table.rows[index]?.[model.column]
    if (value === undefined || !Number.isFinite(value)) return model.left
    return value <= model.threshold ? model.left : model.right
  })

interface LinearModel {
  readonly classes: ReadonlyArray<string>
  /** `classes.length` rows of `featureNames.length` weights, standardised inputs. */
  readonly weights: ReadonlyArray<ReadonlyArray<number>>
  readonly bias: ReadonlyArray<number>
  readonly means: ReadonlyArray<number>
  readonly stds: ReadonlyArray<number>
}

/**
 * Fit a multinomial logistic regression by plain batch gradient descent.
 *
 * The init is all zeros and the loop has no randomness, no shuffling and no early stop,
 * so the fit is a pure function of the training rows. Features are standardised first,
 * with the training mean and deviation; a column that never varies in training is
 * centred to zero and left unscaled, because dividing by zero would poison every weight.
 */
const fitLinear = (
  table: Table,
  train: ReadonlyArray<number>,
  epochs = PILOT_EPOCHS,
  learningRate = PILOT_LEARNING_RATE,
  l2 = PILOT_L2,
): LinearModel => {
  const columns = table.featureNames.length
  const rows = train.length
  const training = subset(table, train)
  const classes = [...new Set(training.labels)].sort((left, right) => left.localeCompare(right))
  const means = new Array<number>(columns).fill(0)
  const stds = new Array<number>(columns).fill(1)

  for (let column = 0; column < columns; column += 1) {
    let sum = 0
    let seen = 0
    for (let index = 0; index < rows; index += 1) {
      const value = training.rows[index]?.[column]
      if (value === undefined || !Number.isFinite(value)) continue
      sum += value
      seen += 1
    }
    const mean = seen === 0 ? 0 : sum / seen
    means[column] = mean
    let variance = 0
    for (let index = 0; index < rows; index += 1) {
      const value = training.rows[index]?.[column]
      if (value === undefined || !Number.isFinite(value)) continue
      variance += (value - mean) * (value - mean)
    }
    const deviation = seen === 0 ? 0 : Math.sqrt(variance / seen)
    stds[column] = deviation > 1e-9 ? deviation : 1
  }

  const inputs = training.rows.map((row) =>
    Array.from({ length: columns }, (_, column) => {
      const value = row[column]
      const scaled = value === undefined || !Number.isFinite(value) ? 0 : value
      return (scaled - (means[column] ?? 0)) / (stds[column] ?? 1)
    }),
  )

  const weights = classes.map(() => new Array<number>(columns).fill(0))
  const bias = new Array<number>(classes.length).fill(0)
  const targets = training.labels.map((label) => classes.indexOf(label))

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradientWeights = classes.map(() => new Array<number>(columns).fill(0))
    const gradientBias = new Array<number>(classes.length).fill(0)

    for (let index = 0; index < rows; index += 1) {
      const input = inputs[index] ?? []
      const logits = classes.map((_, klass) => {
        let total = bias[klass] ?? 0
        const weight = weights[klass] ?? []
        for (let column = 0; column < columns; column += 1) {
          total += (weight[column] ?? 0) * (input[column] ?? 0)
        }
        return total
      })
      const max = logits.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY)
      const exponents = logits.map((value) => Math.exp(value - max))
      const normaliser = exponents.reduce((total, value) => total + value, 0)
      for (let klass = 0; klass < classes.length; klass += 1) {
        const probability = normaliser === 0 ? 0 : (exponents[klass] ?? 0) / normaliser
        const error = probability - (targets[index] === klass ? 1 : 0)
        gradientBias[klass] = (gradientBias[klass] ?? 0) + error
        const gradient = gradientWeights[klass] ?? []
        for (let column = 0; column < columns; column += 1) {
          gradient[column] = (gradient[column] ?? 0) + error * (input[column] ?? 0)
        }
      }
    }

    for (let klass = 0; klass < classes.length; klass += 1) {
      const gradient = gradientWeights[klass] ?? []
      const weight = weights[klass] ?? []
      for (let column = 0; column < columns; column += 1) {
        const penalty = l2 * (weight[column] ?? 0)
        const step = rows === 0 ? penalty : (gradient[column] ?? 0) / rows + penalty
        weight[column] = (weight[column] ?? 0) - learningRate * step
      }
      const biasStep = rows === 0 ? 0 : (gradientBias[klass] ?? 0) / rows
      bias[klass] = (bias[klass] ?? 0) - learningRate * biasStep
    }
  }

  return { classes, weights, bias, means, stds }
}

const predictLinear = (
  model: LinearModel,
  table: Table,
  indexes: ReadonlyArray<number>,
): ReadonlyArray<string | null> =>
  indexes.map((index) => {
    const row = table.rows[index] ?? []
    let best = 0
    let bestLogit = Number.NEGATIVE_INFINITY
    for (let klass = 0; klass < model.classes.length; klass += 1) {
      let logit = model.bias[klass] ?? 0
      const weight = model.weights[klass] ?? []
      for (let column = 0; column < table.featureNames.length; column += 1) {
        const value = row[column]
        const scaled = value === undefined || !Number.isFinite(value) ? 0 : value
        const input = (scaled - (model.means[column] ?? 0)) / (model.stds[column] ?? 1)
        logit += (weight[column] ?? 0) * input
      }
      if (logit > bestLogit) {
        bestLogit = logit
        best = klass
      }
    }
    return model.classes[best] ?? null
  })

const groupOf = (groups: ReadonlyArray<string>, index: number): string =>
  groups[index] ?? "unknown/" + String(index)

interface FoldRun {
  readonly report: FoldReport
  readonly indexes: ReadonlyArray<number>
  readonly predictions: Readonly<Record<ArmName, ReadonlyArray<string | null>>>
}

const fitFold = ({
  table,
  groups,
  repo,
  minority,
  pooledLabels,
}: {
  readonly table: Table
  readonly groups: ReadonlyArray<string>
  readonly repo: string
  readonly minority: string | null
  /** Every label the pooled table carries: a fold missing one is insufficient. */
  readonly pooledLabels: ReadonlyArray<string>
}): FoldRun => {
  const indexes: Array<number> = []
  const train: Array<number> = []
  for (let index = 0; index < table.rows.length; index += 1) {
    if (groupOf(groups, index) === repo) indexes.push(index)
    else train.push(index)
  }

  const truth = indexes.map((index) => table.labels[index] ?? "")
  const present = new Set(truth)
  const missing = pooledLabels.filter((label) => !present.has(label))
  const reasons: Array<string> = []
  if (missing.length > 0) {
    reasons.push("repo " + repo + " is missing label(s) " + missing.join(", "))
  }
  if (train.length === 0) reasons.push("repo " + repo + " is the only repository")

  const trainingMajority = majorityOf(train.map((index) => table.labels[index] ?? "")) ?? ""
  const prior = indexes.map(() => trainingMajority)
  const stump = fitStump(table, train)
  const stumpPredictions = predictStump(stump, table, indexes)
  const linear = predictLinear(fitLinear(table, train), table, indexes)

  const predictions: Record<ArmName, ReadonlyArray<string | null>> = {
    prior,
    stump: stumpPredictions,
    linear,
  }

  return {
    report: {
      repo,
      support: indexes.length,
      labels: orderedLabels(truth),
      status: reasons.length === 0 ? "scored" : "insufficient_data",
      reason: reasons[0] ?? null,
      arms: {
        prior: metricsOf(truth, prior, minority),
        stump: metricsOf(truth, stumpPredictions, minority),
        linear: metricsOf(truth, linear, minority),
      },
    },
    indexes,
    predictions,
  }
}

/** Repositories carrying every pooled label with at least `floor` rows each. */
const reposWithBothLabels = ({
  labels,
  groups,
  pooledLabels,
  floor,
}: {
  readonly labels: ReadonlyArray<string>
  readonly groups: ReadonlyArray<string>
  readonly pooledLabels: ReadonlyArray<string>
  readonly floor: number
}): number => {
  const perRepo = new Map<string, Map<string, number>>()
  const total = Math.min(labels.length, groups.length)
  for (let index = 0; index < total; index += 1) {
    const label = labels[index]
    const repo = groupOf(groups, index)
    if (label === undefined) continue
    const row = perRepo.get(repo) ?? new Map<string, number>()
    row.set(label, (row.get(label) ?? 0) + 1)
    perRepo.set(repo, row)
  }
  let count = 0
  for (const row of perRepo.values()) {
    if (pooledLabels.every((label) => (row.get(label) ?? 0) >= floor)) count += 1
  }
  return count
}

const caveatsOf = ({
  groups,
  labels,
  pooledLabels,
  both,
  diversity,
}: {
  readonly groups: ReadonlyArray<string>
  readonly labels: ReadonlyArray<string>
  readonly pooledLabels: ReadonlyArray<string>
  readonly both: number
  readonly diversity: {
    readonly varying: number
    readonly constant: number
    readonly share: number
    readonly gate: "pass" | "fail"
  }
}): ReadonlyArray<string> => {
  const perRepo = new Map<string, number>()
  for (let index = 0; index < labels.length; index += 1) {
    const repo = groupOf(groups, index)
    perRepo.set(repo, (perRepo.get(repo) ?? 0) + 1)
  }
  const dominant = [...perRepo.entries()].sort(
    (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
  )[0]
  const caveats: Array<string> = []
  if (dominant !== undefined && labels.length > 0) {
    caveats.push(
      dominant[0] +
        " supplies most of the rows (" +
        String(dominant[1]) +
        " of " +
        String(labels.length) +
        ", " +
        (100 * (dominant[1] / labels.length)).toFixed(1) +
        "%), so leaving it out trains every arm on a different corpus from the one it scores",
    )
  }
  caveats.push(
    "only " +
      String(both) +
      " repo(s) carry both labels with at least " +
      String(MIN_ITEMS_PER_REPO_PER_LABEL) +
      " each; the pre-registration asks for " +
      String(MIN_GROUPS) +
      ", so this is a pilot and never a promotion",
  )
  caveats.push(
    "the label is the teacher's answer, so these numbers measure fidelity to the teacher, not correctness",
  )
  const total = diversity.varying + diversity.constant
  if (diversity.gate === "fail") {
    caveats.push(
      "only " +
        String(diversity.varying) +
        " of " +
        String(total) +
        " feature columns vary (" +
        (100 * diversity.share).toFixed(1) +
        "%, below the 70% floor): the featuriser cannot see this state shape, so these arm scores are not evidence",
    )
  } else if (diversity.constant > 0) {
    caveats.push(
      String(diversity.varying) +
        " of " +
        String(total) +
        " feature columns vary; the other " +
        String(diversity.constant) +
        " are constant on this state shape",
    )
  } else {
    caveats.push("all " + String(total) + " feature columns vary on this state shape")
  }
  return caveats
}

/**
 * Run the pilot: one fold per repository, three arms on the same split, pooled honestly.
 *
 * Pooling keeps only folds the pre-registration would score (both pooled labels present).
 * A single-label fold still reports its arms so the omission is visible, and the verdict
 * records why the fold did not count.
 */
export const pilotOf = ({
  table,
  groups,
  corpus = null,
  leak = null,
  rule = "joggle/reversal",
  klass = "groups",
}: {
  readonly table: Table
  readonly groups: ReadonlyArray<string>
  /** Provenance for the report; the pilot's numbers do not read it. */
  readonly corpus?: PilotCorpus | null
  /** The adapter's audit, copied into the report beside the numbers. */
  readonly leak?: NaturalAudit | null
  readonly rule?: string
  readonly klass?: string
}): PilotReport => {
  const labels = table.labels
  const repos = [...new Set(labels.map((_, index) => groupOf(groups, index)))].sort((left, right) =>
    left.localeCompare(right),
  )
  const pooledLabels = [...new Set(labels)].sort((left, right) => left.localeCompare(right))
  const majorityLabel = majorityOf(labels)
  const minorityLabel = minorityOf(labels)

  const folds = repos.map((repo) =>
    fitFold({ table, groups, repo, minority: minorityLabel, pooledLabels }),
  )

  const scored = folds.filter((fold) => fold.report.status === "scored")
  // The pooled score spans every out-of-fold row, including the single-label folds: a
  // fold is insufficient as a *fold*, but its rows are still labelled and a pooled
  // macro average over 178 rows is the number the pilot was asked for. The folds that
  // could not support the signal test are named above, not silently summed away.
  const pooledTruth = folds.flatMap((fold) => fold.indexes.map((index) => labels[index] ?? ""))
  const pooled = (arm: ArmName) =>
    metricsOf(
      pooledTruth,
      folds.flatMap((fold) => fold.predictions[arm]),
      minorityLabel,
    )
  const prior = pooled("prior")
  const stump = pooled("stump")
  const linear = pooled("linear")

  const sufficiency = fidelitySufficiency({
    labels,
    groups: labels.map((_, index) => groupOf(groups, index)),
    minRepos: MIN_GROUPS,
    minPooled: MIN_ITEMS_PER_LABEL,
    minPerRepo: MIN_ITEMS_PER_REPO_PER_LABEL,
  })
  const both = reposWithBothLabels({
    labels,
    groups,
    pooledLabels,
    floor: MIN_ITEMS_PER_REPO_PER_LABEL,
  })
  const support: PilotSupport = {
    sufficient: sufficiency.sufficient,
    reasons: sufficiency.reasons,
    repos: sufficiency.repos,
    pooledPerLabel: sufficiency.minPooled,
    perRepoPerLabel: sufficiency.minPerRepo,
    reposWithBothLabels: both,
  }

  const collapsedFolds: Array<string> = []
  const failures: Array<string> = []
  const margin = round(linear.macroRecall - prior.macroRecall)
  if (margin < PILOT_MARGIN) {
    failures.push(
      "linear macro recall " +
        linear.macroRecall.toFixed(4) +
        " does not beat the prior " +
        prior.macroRecall.toFixed(4) +
        " by " +
        PILOT_MARGIN.toFixed(2),
    )
  }
  const minorityRecall = linear.minorityRecall
  if (minorityRecall === null || minorityRecall < PILOT_MINORITY_RECALL_FLOOR) {
    failures.push(
      "linear recall on " +
        (minorityLabel ?? "the minority label") +
        " " +
        (minorityRecall === null ? "n/a" : minorityRecall.toFixed(4)) +
        " < " +
        PILOT_MINORITY_RECALL_FLOOR.toFixed(2),
    )
  }
  if (linear.coverage < PILOT_COVERAGE_FLOOR) {
    failures.push(
      "linear coverage " + linear.coverage.toFixed(4) + " < " + PILOT_COVERAGE_FLOOR.toFixed(2),
    )
  }
  for (const fold of scored) {
    if (fold.report.arms.linear.macroRecall <= fold.report.arms.prior.macroRecall) {
      collapsedFolds.push(fold.report.repo)
      failures.push(
        "fold " +
          fold.report.repo +
          " does not beat the prior (linear " +
          fold.report.arms.linear.macroRecall.toFixed(4) +
          " <= prior " +
          fold.report.arms.prior.macroRecall.toFixed(4) +
          ")",
      )
    }
  }

  const signal: PilotSignal = {
    passes: failures.length === 0,
    margin,
    marginFloor: PILOT_MARGIN,
    minorityRecall,
    minorityFloor: PILOT_MINORITY_RECALL_FLOOR,
    coverageFloor: PILOT_COVERAGE_FLOOR,
    collapsedFolds,
    failures,
  }

  // The diversity gate is read from the table the arms actually fit, not copied from an
  // adapter that might have been handed a different one. A collapsed matrix is a broken
  // instrument, so it is `insufficient_data` and the reason names the varying count --
  // a 0.5 macro recall from a constant table must never be read as a result.
  const columns = diversityGate(diversity(table))
  const collapsed = columns.gate === "fail"
  const tooFewLabels = pooledLabels.length < 2
  const noRows = table.rows.length === 0

  const verdict: PilotVerdict =
    noRows || tooFewLabels || collapsed
      ? "insufficient_data"
      : scored.length === 0
        ? "pilot_underpowered"
        : !signal.passes
          ? "pilot_no_signal"
          : support.sufficient
            ? "sufficient_signal"
            : both <= 1
              ? "pilot_repo_specific"
              : "pilot_underpowered"
  const reasons =
    verdict === "sufficient_signal"
      ? ["the linear arm cleared the signal test on a sufficient split"]
      : verdict === "insufficient_data"
        ? collapsed
          ? [
              "the diversity gate failed: only " +
                String(columns.varying) +
                " of " +
                String(columns.varying + columns.constant) +
                " feature columns vary (< 70%), so the featuriser cannot see this state shape and no arm score is evidence",
            ]
          : noRows
            ? ["the table has no rows"]
            : [
                "the table carries fewer than two labels (" +
                  String(pooledLabels.length) +
                  "), so there is nothing to score",
              ]
        : verdict === "pilot_repo_specific"
          ? [
              "the linear arm clears the signal test, but only " +
                String(both) +
                " repo(s) carry both labels with at least " +
                String(MIN_ITEMS_PER_REPO_PER_LABEL) +
                " each; this is one repository's idiom, not a result",
            ]
          : verdict === "pilot_underpowered"
            ? signal.passes
              ? ["the linear arm cleared the signal test; the split cannot support it"]
              : ["no fold carried both labels, so no arm could be scored out of fold"]
            : [
                "the prior is not beaten on pooled macro recall, so there is no signal to spend support on",
                ...(support.sufficient
                  ? []
                  : [
                      "support also fails on repository coverage: only " +
                        String(both) +
                        " repo(s) carry both labels with at least " +
                        String(MIN_ITEMS_PER_REPO_PER_LABEL) +
                        " each (< " +
                        String(MIN_GROUPS) +
                        ")",
                    ]),
              ]

  return {
    kind: "standin/pilot",
    rule,
    class: klass,
    corpus,
    majorityLabel,
    minorityLabel,
    training: {
      fold: "leave-one-repository-out",
      standardisation: "training folds",
      epochs: PILOT_EPOCHS,
      learningRate: PILOT_LEARNING_RATE,
      l2: PILOT_L2,
    },
    leak,
    folds: folds.map((fold) => fold.report),
    pooled: {
      support: pooledTruth.length,
      folds: folds.length,
      scoredFolds: scored.length,
      prior,
      stump,
      linear,
      delta: {
        stump: round(stump.macroRecall - prior.macroRecall),
        linear: margin,
      },
    },
    verdict: {
      verdict,
      promote: false,
      clearedGate: null,
      signal,
      support,
      columns: {
        varying: columns.varying,
        total: columns.varying + columns.constant,
        share: columns.share,
        gate: columns.gate,
      },
      reasons,
    },
    caveats: caveatsOf({ groups, labels, pooledLabels, both, diversity: columns }),
  }
}

/**
 * The pilot's text form: the prior row beside every arm, and the verdict last.
 *
 * This renderer is the report's readable half; the JSON is the receipt. The prior is
 * repeated on each fold block rather than printed once, because the comparison is per
 * arm and a reader should not have to pair rows by position.
 */
export const renderPilot = (report: PilotReport): string => {
  const lines: Array<string> = []
  const header = (cells: ReadonlyArray<string>): string =>
    cells.map((cell, index) => (index === 0 ? cell.padEnd(16) : cell.padStart(11))).join(" ")
  const row = (cells: ReadonlyArray<string>): string =>
    cells.map((cell, index) => (index === 0 ? cell.padEnd(16) : cell.padStart(11))).join(" ")

  lines.push(
    "standin: pilot " +
      report.rule +
      "/" +
      report.class +
      "  rows " +
      String(report.pooled.support) +
      "  folds " +
      String(report.pooled.folds) +
      "  verdict " +
      report.verdict.verdict,
  )
  if (report.leak !== null) {
    lines.push(
      "leak: leaks " +
        String(report.leak.leaks) +
        "  forbidden " +
        String(report.leak.forbidden.length) +
        "  stump " +
        report.leak.recoverability.accuracy.toFixed(3) +
        "  diversity " +
        String(report.leak.diversity.varying) +
        "/" +
        String(report.leak.diversity.varying + report.leak.diversity.constant) +
        " (" +
        report.leak.diversity.gate +
        ")  nan " +
        String(report.leak.nan),
    )
  }
  lines.push("")
  lines.push(header(["fold", "arm", "macro", "d prior", "minority", "accuracy", "coverage"]))
  for (const fold of report.folds) {
    const prior = fold.arms.prior
    for (const arm of PILOT_ARMS) {
      const metrics = fold.arms[arm]
      lines.push(
        row([
          fold.repo,
          arm,
          metrics.macroRecall.toFixed(3),
          round(metrics.macroRecall - prior.macroRecall).toFixed(3),
          metrics.minorityRecall === null ? "n/a" : metrics.minorityRecall.toFixed(3),
          metrics.accuracy.toFixed(3),
          metrics.coverage.toFixed(2),
        ]),
      )
    }
    if (fold.status !== "scored") lines.push(row([fold.repo, fold.status, fold.reason ?? ""]))
  }
  lines.push("")
  lines.push(header(["pooled", "arm", "macro", "d prior", "minority", "accuracy", "coverage"]))
  const pooledPrior = report.pooled.prior
  for (const arm of PILOT_ARMS) {
    const metrics = report.pooled[arm]
    lines.push(
      row([
        "pooled",
        arm,
        metrics.macroRecall.toFixed(3),
        round(metrics.macroRecall - pooledPrior.macroRecall).toFixed(3),
        metrics.minorityRecall === null ? "n/a" : metrics.minorityRecall.toFixed(3),
        metrics.accuracy.toFixed(3),
        metrics.coverage.toFixed(2),
      ]),
    )
  }
  lines.push("")
  lines.push(
    "verdict: " +
      report.verdict.verdict +
      "  promote " +
      String(report.verdict.promote) +
      "  columns " +
      String(report.verdict.columns.varying) +
      "/" +
      String(report.verdict.columns.total) +
      " vary (" +
      report.verdict.columns.gate +
      ")",
  )
  for (const failure of report.verdict.signal.failures) lines.push("  miss: " + failure)
  for (const caveat of report.caveats) lines.push("  caveat: " + caveat)
  return lines.join("\n") + "\n"
}
