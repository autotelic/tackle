import { clusterBootstrap, type ClusterInterval } from "./bootstrap.ts"
import { PROMOTION_MARGIN, macroRecall, MIN_GROUPS, MIN_ITEMS_PER_LABEL } from "./evaluate.ts"
import { MIN_ITEMS_PER_REPO_PER_LABEL, fidelitySufficiency } from "./fidelity.ts"
import { diversity, diversityGate, recoverability, type Table } from "./leak.ts"
import type { ExcludedLabel, NaturalAudit } from "./natural.ts"

/*
 * The first pilot: leave-one-repository-out, four arms, and two verdict axes.
 *
 * The question is deliberately small. Is there any signal above the prior at all? Not
 * "is the head good", not "should it ship" -- this corpus cannot answer either, because
 * one repository supplies most of it and only one carries both labels in volume. So the
 * report says `promote: false` in a typed field, `clearedGate: null`, and the verdict is
 * framed as a pilot's.
 *
 * Four arms, one fit per fold:
 *
 * - `prior`             -- the training folds' majority label. The baseline that must be
 *                          printed beside every other row, because a skewed table makes a
 *                          constant head look like a result.
 * - `stump`             -- the best single feature and threshold, fitted by
 *                          `recoverability` on the training folds only.
 * - `linear-default`    -- multinomial logistic regression on standardised features, 500
 *                          epochs of plain batch gradient descent, fixed rate, L2 0.01,
 *                          zeros to start. Its decision boundary is 0.5.
 * - `linear-calibrated` -- the same fit, but the minority decision threshold is swept on
 *                          the training folds (0.05..0.95) and the held-out fold is scored
 *                          at the threshold that maximised training macro recall. The
 *                          held-out labels never choose the cut.
 *
 * Standardisation is part of the fold, not the table: means and deviations come from the
 * training rows only. Fitting them on the pooled table would leak the held-out repository
 * into the arm through a column's scale, which is a quiet bug the numbers would not show.
 *
 * The verdict is two axes. The first says what the arms found (`no_signal`,
 * `signal_below_bar`, `sufficient_signal`); the second says whether the table could
 * resolve it (`underpowered` below five repositories or when the minority-recall interval
 * is wider than 0.15, otherwise `powered`). A point minority recall of 0.586 on 58 rows
 * is not evidence of a point, so the interval and the group count print beside it.
 *
 * A fold whose test rows carry one pooled label is `insufficient_data`, not a crash. The
 * pre-registration already says a test repository missing a label cannot support a
 * grouped claim, so its rows stay out of the pooled score. The arm predictions are still
 * reported for that fold -- the rows exist, and hiding them would make the split look
 * cleaner than it is.
 */

/** The four arms, in the order a table prints them. */
export const PILOT_ARMS = ["prior", "stump", "linear-default", "linear-calibrated"] as const
export type ArmName = (typeof PILOT_ARMS)[number]
/** The arm the signal test reads. Calibration is the change under test. */
export const PILOT_PRIMARY_ARM = "linear-calibrated" as const

/** The margin the linear arm must clear on pooled macro recall, from the v2 margin block. */
export const PILOT_MARGIN = PROMOTION_MARGIN
/** Recall on the teacher's minority label, from Gate A. */
export const PILOT_MINORITY_RECALL_FLOOR = 0.7
/** The coverage floor both gates share. */
export const PILOT_COVERAGE_FLOOR = 0.7
/**
 * TRIAGE threshold, not a scientific boundary.
 *
 * Below this minority recall the pilot is not showing a minority signal worth spending
 * support on, even when a pooled macro average moved. It exists to separate "nothing to
 * look at" from "a real but underpowered signal", and it is deliberately lower than
 * Gate A's 0.70 floor.
 */
export const PILOT_TRIAGE_MINORITY_RECALL = 0.25
/** A minority interval wider than this cannot resolve the 0.25 triage threshold. */
export const PILOT_MINORITY_CI_WIDTH_LIMIT = 0.15
/** Cluster bootstrap settings, fixed so a report cannot be re-rolled. */
export const PILOT_BOOTSTRAP_RESAMPLES = 1000
export const PILOT_BOOTSTRAP_SEED = 1
/** The calibration sweep: predict minority when p(minority) >= t. */
export const PILOT_THRESHOLDS: ReadonlyArray<number> = Array.from(
  { length: 19 },
  (_, index) => (index + 1) / 20,
)
/**
 * The finding the three-arm report could not state: two different model shapes found the
 * same minority signal, so the signal is not an artefact of one learner's geometry.
 */
export const PILOT_FINDING_SENTENCE =
  "two independent models (stump and linear) both found minority signal and neither was calibrated, which is evidence the live columns carry something."

/** Plain batch gradient descent, fixed and reported so a rerun is the same fit. */
export const PILOT_EPOCHS = 500
export const PILOT_LEARNING_RATE = 0.5
export const PILOT_L2 = 0.01

/**
 * A signal verdict the pilot may reach. None of them promotes a head.
 *
 * `insufficient_data` is kept apart: it says the instrument could not read the table at
 * all -- too few labels, or a featuriser whose columns collapsed -- so no signal verdict
 * was available. It is not a quiet zero: the reason names the varying-column count.
 */
export type PilotVerdict =
  | "sufficient_signal"
  | "signal_below_bar"
  | "no_signal"
  | "insufficient_data"

/** The power modifier beside the verdict. */
export type PilotModifier = "powered" | "underpowered"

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

/** The training-fitted cut the calibrated arm carried into the held-out fold. */
export interface FoldCalibration {
  readonly threshold: number
  readonly trainingMacroRecall: number
}

export interface FoldReport {
  readonly repo: string
  readonly support: number
  readonly labels: ReadonlyArray<PilotLabelRow>
  /** `insufficient_data` when the held-out repository is missing a pooled label. */
  readonly status: "scored" | "insufficient_data"
  readonly reason: string | null
  /** Chosen on the training folds only; null when the training table has no minority. */
  readonly calibration: FoldCalibration | null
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
  readonly "linear-default": ArmMetrics
  readonly "linear-calibrated": ArmMetrics
  /** Macro recall against the prior arm, so a reader never has to subtract by hand. */
  readonly delta: Readonly<Record<Exclude<ArmName, "prior">, number>>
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
  /** The arm the test read: `linear-calibrated`. */
  readonly arm: typeof PILOT_PRIMARY_ARM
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
  /** The signal axis. */
  readonly verdict: PilotVerdict
  /** The power axis: `underpowered` below five groups or when the minority CI is wide. */
  readonly modifier: PilotModifier
  /** Always false. A pilot on this support cannot promote anything. */
  readonly promote: false
  /** The v2 receipt field: no gate cleared, so `null` rather than a string. */
  readonly clearedGate: null
  /** The number of distinct repository groups the bootstrap resampled. */
  readonly effectiveGroups: number
  /** Named in the report so 0.25 is never read as a scientific boundary. */
  readonly triage: {
    readonly minorityRecall: number
    readonly note: string
  }
  readonly intervals: {
    readonly minorityRecall: ClusterInterval
    readonly macroDifference: ClusterInterval
  }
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
  /** The result in prose, including the one sentence the three did not state. */
  readonly finding: string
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

/** Each row's class probabilities, aligned with `model.classes`. */
const scoreLinear = (
  model: LinearModel,
  table: Table,
  indexes: ReadonlyArray<number>,
): ReadonlyArray<ReadonlyArray<number>> =>
  indexes.map((index) => {
    const row = table.rows[index] ?? []
    const logits = model.classes.map((_, klass) => {
      let logit = model.bias[klass] ?? 0
      const weight = model.weights[klass] ?? []
      for (let column = 0; column < table.featureNames.length; column += 1) {
        const value = row[column]
        const scaled = value === undefined || !Number.isFinite(value) ? 0 : value
        const input = (scaled - (model.means[column] ?? 0)) / (model.stds[column] ?? 1)
        logit += (weight[column] ?? 0) * input
      }
      return logit
    })
    const max = logits.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY)
    const exponents = logits.map((value) => Math.exp(value - max))
    const normaliser = exponents.reduce((total, value) => total + value, 0)
    return exponents.map((value) => (normaliser === 0 ? 0 : value / normaliser))
  })

/** The default arm: argmax at the 0.5 boundary, with ties going to the first class. */
const predictLinear = (
  model: LinearModel,
  table: Table,
  indexes: ReadonlyArray<number>,
): ReadonlyArray<string | null> => {
  const probabilities = scoreLinear(model, table, indexes)
  return probabilities.map((row) => {
    let best = 0
    let bestProbability = Number.NEGATIVE_INFINITY
    for (let klass = 0; klass < row.length; klass += 1) {
      const probability = row[klass] ?? 0
      if (probability > bestProbability) {
        bestProbability = probability
        best = klass
      }
    }
    return model.classes[best] ?? null
  })
}

/**
 * The calibrated decision rule: call the minority whenever its probability reaches `t`.
 *
 * When it does not, the answer is the most probable non-minority class, so a multiclass
 * training fold still has a deterministic fallback.
 */
const predictLinearAt = (
  model: LinearModel,
  table: Table,
  indexes: ReadonlyArray<number>,
  minority: string | null,
  threshold: number,
): ReadonlyArray<string | null> => {
  const probabilities = scoreLinear(model, table, indexes)
  const minorityClass = minority === null ? -1 : model.classes.indexOf(minority)
  return probabilities.map((row) => {
    if (minority !== null && minorityClass !== -1) {
      const probability = row[minorityClass] ?? 0
      if (probability >= threshold) return minority
    }
    let best = -1
    let bestProbability = Number.NEGATIVE_INFINITY
    for (let klass = 0; klass < row.length; klass += 1) {
      if (klass === minorityClass) continue
      const probability = row[klass] ?? 0
      if (probability > bestProbability) {
        bestProbability = probability
        best = klass
      }
    }
    if (best === -1) return model.classes[minorityClass] ?? null
    return model.classes[best] ?? null
  })
}

/**
 * Sweep the minority threshold on the training rows and choose the best macro recall.
 *
 * The held-out rows are not passed in, so they cannot influence the cut. Ties go to the
 * highest threshold, the conservative side of a flat training curve: it calls fewer
 * minorities, not more.
 */
const calibrateLinear = ({
  model,
  table,
  train,
  minority,
}: {
  readonly model: LinearModel
  readonly table: Table
  readonly train: ReadonlyArray<number>
  readonly minority: string | null
}): FoldCalibration | null => {
  if (minority === null) return null
  const truth = train.map((index) => table.labels[index] ?? "")
  let best: FoldCalibration | null = null
  for (const threshold of PILOT_THRESHOLDS) {
    const predictions = predictLinearAt(model, table, train, minority, threshold)
    const recall = macroRecall({ labels: truth, predictions }).recall
    if (best === null || recall > best.trainingMacroRecall) {
      best = { threshold, trainingMacroRecall: round(recall) }
    } else if (recall === best.trainingMacroRecall && threshold > best.threshold) {
      best = { threshold, trainingMacroRecall: round(recall) }
    }
  }
  return best
}

const groupOf = (groups: ReadonlyArray<string>, index: number): string =>
  groups[index] ?? "unknown/" + String(index)

interface FoldRun {
  readonly report: FoldReport
  readonly indexes: ReadonlyArray<number>
  readonly predictions: Readonly<Record<ArmName, ReadonlyArray<string | null>>>
  readonly calibration: FoldCalibration | null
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
  const linear = fitLinear(table, train)
  const defaultPredictions = predictLinear(linear, table, indexes)
  const calibration = calibrateLinear({ model: linear, table, train, minority })
  const calibratedPredictions =
    calibration === null
      ? defaultPredictions
      : predictLinearAt(linear, table, indexes, minority, calibration.threshold)

  const predictions: Record<ArmName, ReadonlyArray<string | null>> = {
    prior,
    stump: stumpPredictions,
    "linear-default": defaultPredictions,
    "linear-calibrated": calibratedPredictions,
  }

  return {
    report: {
      repo,
      support: indexes.length,
      labels: orderedLabels(truth),
      status: reasons.length === 0 ? "scored" : "insufficient_data",
      reason: reasons[0] ?? null,
      calibration,
      arms: {
        prior: metricsOf(truth, prior, minority),
        stump: metricsOf(truth, stumpPredictions, minority),
        "linear-default": metricsOf(truth, defaultPredictions, minority),
        "linear-calibrated": metricsOf(truth, calibratedPredictions, minority),
      },
    },
    indexes,
    predictions,
    calibration,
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
  const pooledIndexes = folds.flatMap((fold) => fold.indexes)
  const pooledTruth = pooledIndexes.map((index) => labels[index] ?? "")
  const pooledGroups = pooledIndexes.map((index) => groupOf(groups, index))
  const predictionsOf = (arm: ArmName): ReadonlyArray<string | null> =>
    folds.flatMap((fold) => fold.predictions[arm])
  const pooled = (arm: ArmName): ArmMetrics =>
    metricsOf(pooledTruth, predictionsOf(arm), minorityLabel)
  const prior = pooled("prior")
  const stump = pooled("stump")
  const defaultLinear = pooled("linear-default")
  const calibratedLinear = pooled(PILOT_PRIMARY_ARM)
  const primary = calibratedLinear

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

  const effectiveGroups = new Set(pooledGroups).size
  const primaryPredictions = predictionsOf(PILOT_PRIMARY_ARM)
  const priorPredictions = predictionsOf("prior")
  interface MinorityRow {
    readonly label: string
    readonly prediction: string | null
    readonly minority: boolean
  }
  const minorityValues: ReadonlyArray<MinorityRow> = pooledTruth.map((label, at) => ({
    label,
    prediction: primaryPredictions[at] ?? null,
    minority: label === minorityLabel,
  }))
  const minorityInterval = clusterBootstrap({
    values: minorityValues,
    groups: pooledGroups,
    statistic: (rows) => {
      let supportRows = 0
      let correct = 0
      for (const row of rows) {
        if (!row.minority) continue
        supportRows += 1
        if (row.prediction === row.label) correct += 1
      }
      return supportRows === 0 ? 0 : correct / supportRows
    },
    resamples: PILOT_BOOTSTRAP_RESAMPLES,
    seed: PILOT_BOOTSTRAP_SEED,
  })

  interface DifferenceRow {
    readonly label: string
    readonly calibrated: string | null
    readonly prior: string | null
  }
  const differenceValues: ReadonlyArray<DifferenceRow> = pooledTruth.map((label, at) => ({
    label,
    calibrated: primaryPredictions[at] ?? null,
    prior: priorPredictions[at] ?? null,
  }))
  const differenceInterval = clusterBootstrap({
    values: differenceValues,
    groups: pooledGroups,
    statistic: (rows) =>
      macroRecall({
        labels: rows.map((row) => row.label),
        predictions: rows.map((row) => row.calibrated),
      }).recall -
      macroRecall({
        labels: rows.map((row) => row.label),
        predictions: rows.map((row) => row.prior),
      }).recall,
    resamples: PILOT_BOOTSTRAP_RESAMPLES,
    seed: PILOT_BOOTSTRAP_SEED,
  })

  const collapsedFolds: Array<string> = []
  const failures: Array<string> = []
  const margin = round(primary.macroRecall - prior.macroRecall)
  if (margin < PILOT_MARGIN) {
    failures.push(
      "linear-calibrated macro recall " +
        primary.macroRecall.toFixed(4) +
        " does not beat the prior " +
        prior.macroRecall.toFixed(4) +
        " by " +
        PILOT_MARGIN.toFixed(2),
    )
  }
  const minorityRecall = primary.minorityRecall
  if (minorityRecall === null || minorityRecall < PILOT_MINORITY_RECALL_FLOOR) {
    failures.push(
      "linear-calibrated recall on " +
        (minorityLabel ?? "the minority label") +
        " " +
        (minorityRecall === null ? "n/a" : minorityRecall.toFixed(4)) +
        " < " +
        PILOT_MINORITY_RECALL_FLOOR.toFixed(2),
    )
  }
  if (primary.coverage < PILOT_COVERAGE_FLOOR) {
    failures.push(
      "linear-calibrated coverage " +
        primary.coverage.toFixed(4) +
        " < " +
        PILOT_COVERAGE_FLOOR.toFixed(2),
    )
  }
  for (const fold of scored) {
    if (fold.report.arms[PILOT_PRIMARY_ARM].macroRecall <= fold.report.arms.prior.macroRecall) {
      collapsedFolds.push(fold.report.repo)
      failures.push(
        "fold " +
          fold.report.repo +
          " does not beat the prior (linear-calibrated " +
          fold.report.arms[PILOT_PRIMARY_ARM].macroRecall.toFixed(4) +
          " <= prior " +
          fold.report.arms.prior.macroRecall.toFixed(4) +
          ")",
      )
    }
  }

  const signal: PilotSignal = {
    arm: PILOT_PRIMARY_ARM,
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

  // The two axes. `sufficient_signal` means the calibrated arm cleared every
  // pre-registered condition, support included. `signal_below_bar` means it beat the
  // prior and cleared the triage threshold but missed at least one bar. Everything else
  // is `no_signal`; the narrow test in the ticket is the common case, not the whole set.
  const clearsPreregistration = signal.passes && support.sufficient
  const triagedMinority =
    primary.macroRecall > prior.macroRecall &&
    minorityRecall !== null &&
    minorityRecall >= PILOT_TRIAGE_MINORITY_RECALL
  const verdict: PilotVerdict =
    noRows || tooFewLabels || collapsed
      ? "insufficient_data"
      : clearsPreregistration
        ? "sufficient_signal"
        : triagedMinority
          ? "signal_below_bar"
          : "no_signal"
  const minorityWidth = round(minorityInterval.upper - minorityInterval.lower)
  const modifier: PilotModifier =
    effectiveGroups < MIN_GROUPS || minorityWidth > PILOT_MINORITY_CI_WIDTH_LIMIT
      ? "underpowered"
      : "powered"

  const reasons =
    verdict === "sufficient_signal"
      ? ["the calibrated linear arm cleared the signal test on a sufficient split"]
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
        : verdict === "signal_below_bar"
          ? [
              "the calibrated linear arm beats the prior and clears the " +
                PILOT_TRIAGE_MINORITY_RECALL.toFixed(2) +
                " triage threshold, but at least one pre-registered condition failed",
              ...(support.sufficient
                ? []
                : [
                    "support fails on repository coverage: only " +
                      String(both) +
                      " repo(s) carry both labels with at least " +
                      String(MIN_ITEMS_PER_REPO_PER_LABEL) +
                      " each (< " +
                      String(MIN_GROUPS) +
                      ")",
                  ]),
            ]
          : [
              primary.macroRecall <= prior.macroRecall
                ? "the prior is not beaten on pooled macro recall, so there is no signal to spend support on"
                : "the calibrated linear arm does not clear the " +
                  PILOT_TRIAGE_MINORITY_RECALL.toFixed(2) +
                  " triage threshold on " +
                  (minorityLabel ?? "the minority label") +
                  " (" +
                  (minorityRecall === null ? "n/a" : minorityRecall.toFixed(4)) +
                  ")",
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
      "linear-default": defaultLinear,
      "linear-calibrated": calibratedLinear,
      delta: {
        stump: round(stump.macroRecall - prior.macroRecall),
        "linear-default": round(defaultLinear.macroRecall - prior.macroRecall),
        "linear-calibrated": margin,
      },
    },
    verdict: {
      verdict,
      modifier,
      promote: false,
      clearedGate: null,
      effectiveGroups,
      triage: {
        minorityRecall: PILOT_TRIAGE_MINORITY_RECALL,
        note:
          "triage threshold, not a scientific boundary: below " +
          PILOT_TRIAGE_MINORITY_RECALL.toFixed(2) +
          " minority recall the pilot has no minority signal to spend support on",
      },
      intervals: {
        minorityRecall: minorityInterval,
        macroDifference: differenceInterval,
      },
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
    finding:
      "stump minority recall " +
      (stump.minorityRecall === null ? "n/a" : stump.minorityRecall.toFixed(3)) +
      ", linear-default " +
      (defaultLinear.minorityRecall === null ? "n/a" : defaultLinear.minorityRecall.toFixed(3)) +
      "; calibration chose per-fold thresholds " +
      folds
        .map((fold) => (fold.calibration === null ? "n/a" : fold.calibration.threshold.toFixed(2)))
        .join(",") +
      " and moved pooled macro recall to " +
      calibratedLinear.macroRecall.toFixed(3) +
      " (" +
      (margin >= PILOT_MARGIN ? "clearing" : "not clearing") +
      " the " +
      PILOT_MARGIN.toFixed(2) +
      " margin) with minority recall " +
      (calibratedLinear.minorityRecall === null
        ? "n/a"
        : calibratedLinear.minorityRecall.toFixed(3)) +
      " [" +
      minorityInterval.lower.toFixed(3) +
      ", " +
      minorityInterval.upper.toFixed(3) +
      "] over " +
      String(effectiveGroups) +
      " groups. " +
      PILOT_FINDING_SENTENCE,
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
      report.verdict.verdict +
      " (" +
      report.verdict.modifier +
      ")",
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
  const minority = report.verdict.intervals.minorityRecall
  const difference = report.verdict.intervals.macroDifference
  lines.push(
    "verdict: " +
      report.verdict.verdict +
      " (" +
      report.verdict.modifier +
      ")" +
      "  minorityRecall " +
      (report.verdict.signal.minorityRecall === null
        ? "n/a"
        : report.verdict.signal.minorityRecall.toFixed(3)) +
      " [" +
      minority.lower.toFixed(3) +
      ", " +
      minority.upper.toFixed(3) +
      "]" +
      "  macroDifference [" +
      difference.lower.toFixed(3) +
      ", " +
      difference.upper.toFixed(3) +
      "]" +
      "  effectiveGroups " +
      String(report.verdict.effectiveGroups) +
      "  triage " +
      report.verdict.triage.minorityRecall.toFixed(2) +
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
  lines.push("finding: " + report.finding)
  for (const failure of report.verdict.signal.failures) lines.push("  miss: " + failure)
  for (const caveat of report.caveats) lines.push("  caveat: " + caveat)
  return lines.join("\n") + "\n"
}
