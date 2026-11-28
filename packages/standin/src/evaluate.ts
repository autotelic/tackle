import { createHash } from "node:crypto"

/*
 * The baseline, the evaluation, and the numbers the promotion gate reads.
 *
 * A corpus emitted for `joggle/single-path` is balanced by family on purpose:
 * equal support for the three recipes is what makes a near-miss visible. The two
 * rule labels are 40/80 because `near_miss` is a legitimate local, which is also
 * why a naive majority baseline cannot use the corpus's own support. The ledger says the same shape is 85% majority, so
 * every number here is reported twice -- once balanced, once prior-weighted --
 * under different names. Borrowing one for the other is the mistake this file
 * exists to make impossible: a balanced corpus flatters a head by construction,
 * and a promotion gate that read the balanced accuracy would promote the
 * constant-majority predictor.
 *
 * Three buckets, always: judged-correct, judged-wrong, and unlooked. A head that
 * abstains has not said "no"; it has not looked, and the denominator of every
 * rate says which of the three it used.
 */

/** The label a conformance head is supposed to catch. */
export const VIOLATION_LABEL = "reimplements"

/** The ledger's observed majority share for the single-path shape. */
export const OBSERVED_PRIOR = 0.85

/** The ledger's majority label for the single-path shape. */
export const OBSERVED_MAJORITY_LABEL = "legitimate_local"

/**
 * Where `OBSERVED_PRIOR` comes from.
 *
 * The corpus is balanced by family (40 reimplements, 40 legitimate_local, 40
 * near_miss), so the rule labels are 40/80 by construction; the ledger is not
 * balanced at all. This sentence travels with every artifact so a reader can
 * tell a prior-weighted number from a balanced one without opening the ledger.
 */
export const OBSERVED_PRIOR_SOURCE =
  "ledger shape legitimate_local/not_a_derivation/reimplements, n=1,753, 85% majority"

/** The prior used to weight a report, and the labels it splits the remainder across. */
export interface PriorStatement {
  readonly majority: number
  readonly majorityLabel: string
  readonly source: string
  readonly weights: Readonly<Record<string, number>>
}

/**
 * One observation, as a corpus line offers it.
 *
 * `hash` identifies the observation a head answers: the question and its state,
 * not the label or the generator's provenance. A label in the hash would let a
 * head look up the answer by changing the question.
 */
export interface CorpusItem {
  readonly hash: string
  readonly label: string
  readonly question: unknown
  readonly state: unknown
  /**
   * The generator's grouping key, when the corpus carries one.
   *
   * A grouped split must not re-derive its folds from the label, so the key travels
   * with the item. An older corpus that lacks it degrades to one group per item; the
   * separability audit names that fallback instead of pretending the split is grouped.
   */
  readonly group?: string | undefined
}

/** A parsed corpus and the hash its manifest would carry. */
export interface Corpus {
  readonly items: ReadonlyArray<CorpusItem>
  readonly corpusHash: string
}

/** One answer a head can give: a label, and the probability it stands behind it with. */
export interface HeadAnswer {
  readonly label: string
  readonly probability?: number
}

/** A head over one observation. `undefined` is an abstention, never a zero. */
export type CorpusHead = (item: CorpusItem) => HeadAnswer | undefined

/** The persisted form of a head: item hash to label, or to label and probability. */
export type AnswerMap = Readonly<
  Record<string, string | { readonly label: string; readonly probability?: number }>
>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Twelve places, so a prior split does not persist 0.15000000000000002. */
const round = (value: number): number => Math.round(value * 1e12) / 1e12

/**
 * Stable JSON, byte-compatible with joggle's `canonical`.
 *
 * The corpus hash is shared with the generating tool, so this is not free to be
 * merely equivalent: key order and separators have to match or the gate refuses
 * a corpus that is actually current.
 */
export const canonical = (value: unknown): string => {
  const encode = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map((entry) => encode(entry))
    if (isRecord(input)) {
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(input).sort((left, right) => left.localeCompare(right))) {
        out[key] = encode(input[key])
      }
      return out
    }
    return input
  }
  return JSON.stringify(encode(value))
}

/** A short content hash, the same width joggle uses for corpus and item identity. */
export const shortHash = (value: string): string =>
  createHash("sha1").update(value).digest("hex").slice(0, 16)

/** The identity of one observation: its question and its state. */
export const itemHashOf = (item: { readonly question: unknown; readonly state: unknown }): string =>
  shortHash(canonical({ question: item.question, state: item.state }))

/**
 * The hash of a corpus, over the sorted canonical items.
 *
 * Sorting is what lets a reordered file keep its identity, and canonical JSON is
 * what lets a reformatted one keep it too. A changed byte still changes the hash.
 */
export const corpusHashOf = (items: ReadonlyArray<unknown>): string =>
  shortHash(
    items
      .map((item) => canonical(item))
      .sort((left, right) => left.localeCompare(right))
      .join("\n"),
  )

/**
 * Read a corpus defensively.
 *
 * A malformed line is skipped rather than made a finding: the hash then covers
 * what was read, and the gate refuses a corpus that no longer matches the head's
 * manifest. Silence about the skipped line would be worse than either.
 */
export const loadCorpus = (text: string): Corpus => {
  const raw: Array<unknown> = []
  const items: Array<CorpusItem> = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    raw.push(parsed)
    if (!isRecord(parsed)) continue
    const label = parsed["label"]
    if (typeof label !== "string") continue
    const provenance = parsed["provenance"]
    const group =
      isRecord(provenance) && typeof provenance["group"] === "string"
        ? provenance["group"]
        : undefined
    items.push({
      hash: itemHashOf({ question: parsed["question"], state: parsed["state"] }),
      label,
      question: parsed["question"],
      state: parsed["state"],
      group,
    })
  }
  return { items, corpusHash: corpusHashOf(raw) }
}

const labelCounts = (items: ReadonlyArray<CorpusItem>): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  for (const item of items) counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
  return counts
}

/** Labels in descending support, ties broken by name so two runs order the same. */
const orderedLabels = (counts: ReadonlyMap<string, number>): ReadonlyArray<string> =>
  [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([label]) => label)

/** The label the prior calls the majority. A balanced corpus cannot answer this. */
const resolveMajority = (
  labels: ReadonlyArray<string>,
  counts: ReadonlyMap<string, number>,
  requested: string | undefined,
): string => {
  if (requested !== undefined) return requested
  return labels[0] ?? OBSERVED_MAJORITY_LABEL
}

/**
 * Split the prior across the labels: the majority takes its observed share and
 * the rest divide the remainder evenly.
 *
 * The corpus does not carry the ledger's minority split, and inventing one would
 * make a precision look more measured than it is. An even split is the one
 * assumption that changes no recall on any single label.
 */
const priorWeightsOf = (
  labels: ReadonlyArray<string>,
  majorityLabel: string,
  majorityShare: number,
): Readonly<Record<string, number>> => {
  const rest = labels.filter((label) => label !== majorityLabel)
  const each = rest.length === 0 ? 0 : round((1 - majorityShare) / rest.length)
  const weights: Record<string, number> = {}
  for (const label of labels) weights[label] = label === majorityLabel ? majorityShare : each
  return weights
}

const priorStatementOf = (
  labels: ReadonlyArray<string>,
  counts: ReadonlyMap<string, number>,
  prior: number,
  majorityLabel: string | undefined,
  source: string,
): PriorStatement => {
  const majority = resolveMajority(labels, counts, majorityLabel)
  return {
    majority: prior,
    majorityLabel: majority,
    source,
    weights: priorWeightsOf(labels, majority, prior),
  }
}

/** One label's baseline: what the constant-majority predictor does to it. */
export interface BaselineLabel {
  readonly label: string
  readonly support: number
  readonly majority: boolean
  readonly prior: number
  /** Accuracy on this label's own items: 1 for the majority, 0 for every other. */
  readonly constantAccuracy: number
  /** The same number as a recall, which is what the gate compares a head against. */
  readonly recall: number
  /** Recall is unchanged by reweighting within a class, and is stated so on purpose. */
  readonly priorWeightedRecall: number
  /** The prior-weighted contribution to the overall accuracy. */
  readonly priorWeightedAccuracy: number
  /** A constant predictor on a balanced L-label split is right 1/L of the time. */
  readonly balancedAccuracy: number
}

/** The constant-majority baseline, with balanced and prior-weighted numbers named apart. */
export interface BaselineReport {
  readonly kind: "standin/baseline"
  readonly corpus: string | null
  readonly corpusHash: string
  readonly support: number
  readonly labels: ReadonlyArray<BaselineLabel>
  readonly prior: PriorStatement
  readonly priorWeightedAccuracy: number
  readonly balancedAccuracy: number
}

/**
 * The baseline, both ways.
 *
 * `priorWeightedAccuracy` is the number to compare a candidate against: it is
 * what the constant-majority predictor scores once the balanced corpus is
 * reweighted to the ledger's shape. `balancedAccuracy` is the number that makes
 * a balanced corpus look harmless (1/labels). They are both returned, under
 * names that say which is which.
 */
export const baseline = ({
  corpus,
  prior = OBSERVED_PRIOR,
  majorityLabel,
  source = OBSERVED_PRIOR_SOURCE,
  corpusPath,
}: {
  readonly corpus: Corpus | ReadonlyArray<CorpusItem>
  readonly prior?: number
  readonly majorityLabel?: string | undefined
  readonly source?: string | undefined
  readonly corpusPath?: string | undefined
}): BaselineReport => {
  const loaded: Corpus = Array.isArray(corpus)
    ? { items: corpus, corpusHash: "" }
    : (corpus as Corpus)
  const items = loaded.items
  const corpusHash = loaded.corpusHash
  const counts = labelCounts(items)
  const labels = orderedLabels(counts)
  const statement = priorStatementOf(labels, counts, prior, majorityLabel, source)
  const rows: Array<BaselineLabel> = []
  let priorWeightedAccuracy = 0
  let balancedAccuracy = 0
  for (const label of labels) {
    const support = counts.get(label) ?? 0
    const constantAccuracy = label === statement.majorityLabel ? 1 : 0
    const weighted = (statement.weights[label] ?? 0) * constantAccuracy
    const balanced = labels.length === 0 ? 0 : 1 / labels.length
    rows.push({
      label,
      support,
      majority: label === statement.majorityLabel,
      prior: statement.weights[label] ?? 0,
      constantAccuracy,
      recall: constantAccuracy,
      priorWeightedRecall: constantAccuracy,
      priorWeightedAccuracy: weighted,
      balancedAccuracy: balanced,
    })
    priorWeightedAccuracy += weighted
    balancedAccuracy += balanced * constantAccuracy
  }
  return {
    kind: "standin/baseline",
    corpus: corpusPath ?? null,
    corpusHash,
    support: items.length,
    labels: rows,
    prior: statement,
    priorWeightedAccuracy: round(priorWeightedAccuracy),
    balancedAccuracy: round(balancedAccuracy),
  }
}

/** One scored observation: the truth, the head's answer or abstention, and its group. */
export interface Decision {
  readonly hash: string
  readonly label: string
  /** The head's answer, or null when it abstained (declined or was withheld). */
  readonly predicted: string | null
  /** The grouping key, so a promotion bootstrap resamples recipes and not items. */
  readonly group: string
}

/** A paired table: truths and predictions of equal length. */
export interface DecisionTable {
  readonly labels: ReadonlyArray<string>
  readonly predictions: ReadonlyArray<string | null>
}

/**
 * Macro recall, both ways.
 *
 * `recall` counts an abstention as wrong: the truth is present, so its label's
 * denominator includes the item and the head earns nothing for it. That is the primary
 * metric the pre-registration names, and it is the number a coverage floor cannot
 * flatter.
 *
 * `recallExcludingAbstentions` removes abstained items from the denominator and drops
 * a label with no answers from the macro average. It is a separate column on purpose:
 * a head can make this one look good by abstaining, and reading it without `coverage`
 * is how a quiet model passes a gate.
 */
export interface MacroRecall {
  /** How many labels have support in the table; chance is `1 / labels`. */
  readonly labels: number
  readonly support: number
  readonly answered: number
  readonly coverage: number
  readonly chance: number
  readonly recall: number
  readonly recallExcludingAbstentions: number
}

/**
 * Macro-averaged recall over the labels present, with abstentions counted wrong.
 *
 * The table is a pair of equal-length arrays, not the feature matrix: this metric is
 * about answers, and reading it from features would answer a different question.
 */
export const macroRecall = (table: DecisionTable): MacroRecall => {
  const stats = new Map<string, { support: number; answered: number; correct: number }>()
  const total = Math.min(table.labels.length, table.predictions.length)
  for (let index = 0; index < total; index += 1) {
    const label = table.labels[index]
    if (label === undefined) continue
    const entry = stats.get(label) ?? { support: 0, answered: 0, correct: 0 }
    entry.support += 1
    const predicted = table.predictions[index]
    if (predicted !== null && predicted !== undefined) {
      entry.answered += 1
      if (predicted === label) entry.correct += 1
    }
    stats.set(label, entry)
  }

  let recallSum = 0
  let answeredRecallSum = 0
  let answeredLabels = 0
  let answered = 0
  for (const entry of stats.values()) {
    recallSum += entry.support === 0 ? 0 : entry.correct / entry.support
    if (entry.answered > 0) {
      answeredRecallSum += entry.correct / entry.answered
      answeredLabels += 1
    }
    answered += entry.answered
  }

  const labels = stats.size
  return {
    labels,
    support: total,
    answered,
    coverage: total === 0 ? 0 : round(answered / total),
    chance: labels === 0 ? 0 : round(1 / labels),
    recall: labels === 0 ? 0 : round(recallSum / labels),
    recallExcludingAbstentions:
      answeredLabels === 0 ? 0 : round(answeredRecallSum / answeredLabels),
  }
}

/** A paired confidence interval for the difference of the primary metric. */
export interface ConfidenceInterval {
  readonly lower: number
  readonly upper: number
}

/** The result of a paired group bootstrap, including the point estimate it brackets. */
export interface PairedBootstrap extends ConfidenceInterval {
  readonly metric: "macro recall"
  readonly difference: number
  readonly resamples: number
  readonly groups: number
  readonly seed: number
}

/** A 95% interval excludes zero when the lower bound is above it for an improvement. */
const quantile = (sorted: ReadonlyArray<number>, share: number): number => {
  if (sorted.length === 0) return 0
  const position = (sorted.length - 1) * share
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const low = sorted[lower] ?? 0
  const high = sorted[upper] ?? low
  return low + (high - low) * (position - lower)
}

/**
 * Resample groups, not items, and return the percentiles of the paired difference.
 *
 * The group is the unit of independence: items in one recipe share a structure, so an
 * item bootstrap would report an interval narrower than the evidence. Both arms are
 * always rebuilt from the same resampled groups, which is what makes the interval an
 * interval of the *difference* rather than of two unrelated scores.
 *
 * The PRNG is mulberry32 with a fixed seed, so a re-run over one artifact prints the
 * same interval and a promotion cannot be re-rolled into existence.
 */
export const pairedBootstrap = ({
  head,
  baseline,
  groups,
  resamples = 10000,
  seed = 1,
}: {
  readonly head: DecisionTable
  readonly baseline: DecisionTable
  readonly groups: ReadonlyArray<string>
  readonly resamples?: number
  readonly seed?: number
}): PairedBootstrap => {
  const total = head.labels.length
  if (baseline.labels.length !== total || groups.length !== total) {
    throw new Error(
      "pairedBootstrap needs equal-length head, baseline and groups (" +
        String(total) +
        "/" +
        String(baseline.labels.length) +
        "/" +
        String(groups.length) +
        ")",
    )
  }

  const indexOfGroup = new Map<string, Array<number>>()
  for (let index = 0; index < total; index += 1) {
    const group = groups[index] ?? "item/" + String(index)
    const members = indexOfGroup.get(group) ?? []
    members.push(index)
    indexOfGroup.set(group, members)
  }
  const names = [...indexOfGroup.keys()].sort((left, right) => left.localeCompare(right))
  if (names.length === 0) {
    return {
      metric: "macro recall",
      difference: 0,
      lower: 0,
      upper: 0,
      resamples,
      groups: 0,
      seed,
    }
  }

  const point = (table: DecisionTable): number => macroRecall(table).recall
  const difference = round(point(head) - point(baseline))

  let state = seed >>> 0
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }

  const differences: Array<number> = []
  for (let draw = 0; draw < Math.max(1, resamples); draw += 1) {
    const picked: Array<number> = []
    for (let step = 0; step < names.length; step += 1) {
      const at = Math.min(names.length - 1, Math.floor(random() * names.length))
      const name = names[at]
      if (name === undefined) continue
      for (const index of indexOfGroup.get(name) ?? []) picked.push(index)
    }
    const labels = picked.map((index) => head.labels[index] ?? "")
    const headPredictions = picked.map((index) => head.predictions[index] ?? null)
    const baselinePredictions = picked.map((index) => baseline.predictions[index] ?? null)
    differences.push(
      round(
        macroRecall({ labels, predictions: headPredictions }).recall -
          macroRecall({ labels, predictions: baselinePredictions }).recall,
      ),
    )
  }
  differences.sort((left, right) => left - right)
  return {
    metric: "macro recall",
    difference,
    lower: quantile(differences, 0.025),
    upper: quantile(differences, 0.975),
    resamples: Math.max(1, resamples),
    groups: names.length,
    seed,
  }
}

/** The smallest support a label's recall can rest on before the result is thin. */
export const MIN_ITEMS_PER_LABEL = 30
/** The fewest groups a paired bootstrap can resample and mean much. */
export const MIN_GROUPS = 5
/** The signed margin a head must beat the prior by at the point estimate. */
export const PROMOTION_MARGIN = 0.05
/**
 * A difference interval wider than this is uninformative about a 5-point effect.
 *
 * The threshold is deliberately coarse. A 0.10 half-width rule would classify every
 * crossing-zero 5-point result as insufficient, but that case is a refusal the margin
 * rule already names, not a data gap.
 */
export const MAX_DIFFERENCE_WIDTH = 0.5

/** Whether a comparison has enough data to be a verdict at all. */
export interface DataSufficiency {
  readonly insufficient: boolean
  readonly verdict: "insufficient_data" | "sufficient"
  readonly reasons: ReadonlyArray<string>
  readonly minSupport: number
  readonly groups: number
  readonly width: number | null
}

/**
 * `insufficient_data` is not a failure.
 *
 * A label with fewer than 30 test items, fewer than five groups, or a difference
 * interval too wide to resolve a five-point effect cannot support a promotion
 * verdict. Recording that as "insufficient_data" keeps a thin corpus from being
 * written down as a clean refusal.
 */
export const insufficientData = ({
  table,
  groups,
  interval,
  minItemsPerLabel = MIN_ITEMS_PER_LABEL,
  minGroups = MIN_GROUPS,
  maxWidth = MAX_DIFFERENCE_WIDTH,
}: {
  readonly table: DecisionTable
  readonly groups: ReadonlyArray<string>
  readonly interval?: ConfidenceInterval | undefined
  readonly minItemsPerLabel?: number
  readonly minGroups?: number
  readonly maxWidth?: number
}): DataSufficiency => {
  const support = new Map<string, number>()
  for (const label of table.labels) support.set(label, (support.get(label) ?? 0) + 1)
  const reasons: Array<string> = []
  let minSupport = support.size === 0 ? 0 : Number.POSITIVE_INFINITY
  for (const [label, count] of support) {
    minSupport = Math.min(minSupport, count)
    if (count < minItemsPerLabel) {
      reasons.push(
        "label " +
          label +
          " has " +
          String(count) +
          " test items (< " +
          String(minItemsPerLabel) +
          ")",
      )
    }
  }
  const groupCount = new Set(groups).size
  if (groupCount < minGroups) {
    reasons.push(String(groupCount) + " groups (< " + String(minGroups) + ")")
  }
  const width = interval === undefined ? null : round(interval.upper - interval.lower)
  if (width !== null && width > maxWidth) {
    reasons.push(
      "CI width " +
        width.toFixed(2) +
        " cannot distinguish a " +
        String(Math.round(PROMOTION_MARGIN * 100)) +
        "-point effect",
    )
  }
  return {
    insufficient: reasons.length > 0,
    verdict: reasons.length > 0 ? "insufficient_data" : "sufficient",
    reasons,
    minSupport: Number.isFinite(minSupport) ? minSupport : 0,
    groups: groupCount,
    width,
  }
}

/** One Noul's Brier skill, with the reference it was scored against. */
export interface BrierSkill {
  readonly bss: number
  readonly brier: number
  readonly reference: number
  /** The training-group base rate an abstention is imputed at. */
  readonly pbar: number
  readonly coverage: number
  readonly answered: number
  readonly support: number
}

/**
 * Brier skill score with abstentions imputed at the *training* base rate.
 *
 * `pbarFrom` is the outcomes of the training groups, never the test labels: estimating
 * the base rate from the same rows that are scored would let the reference and the
 * model share their error. A fully abstaining model is imputed at `pbar` everywhere,
 * so its Brier score equals the reference and its skill is exactly zero -- abstaining
 * buys nothing, and it cannot be mistaken for a good prediction.
 */
export const brierSkill = ({
  predictions,
  labels,
  pbarFrom,
}: {
  readonly predictions: ReadonlyArray<number | null>
  readonly labels: ReadonlyArray<0 | 1>
  readonly pbarFrom: ReadonlyArray<0 | 1>
}): BrierSkill => {
  const pbar =
    pbarFrom.length === 0
      ? 0
      : pbarFrom.reduce<number>((sum, value) => sum + value, 0) / pbarFrom.length
  const total = Math.min(predictions.length, labels.length)
  let brier = 0
  let reference = 0
  let answered = 0
  for (let index = 0; index < total; index += 1) {
    const label = labels[index] ?? 0
    const prediction = predictions[index]
    const imputed =
      prediction !== null && prediction !== undefined && Number.isFinite(prediction)
        ? prediction
        : pbar
    if (prediction !== null && prediction !== undefined && Number.isFinite(prediction)) {
      answered += 1
    }
    brier += (label - imputed) ** 2
    reference += (label - pbar) ** 2
  }
  const brierMean = total === 0 ? 0 : brier / total
  const referenceMean = total === 0 ? 0 : reference / total
  return {
    bss: referenceMean === 0 ? 0 : round(1 - brierMean / referenceMean),
    brier: round(brierMean),
    reference: round(referenceMean),
    pbar: round(pbar),
    coverage: total === 0 ? 0 : round(answered / total),
    answered,
    support: total,
  }
}

/** One label's result under a head, with both the count and the weighted rate. */
export interface LabelEvaluation {
  readonly label: string
  readonly support: number
  readonly predicted: number
  readonly correct: number
  readonly precision: number
  readonly recall: number
  readonly priorWeightedPrecision: number
  readonly priorWeightedRecall: number
}

/** The three buckets, plus the judged subset that is right or wrong. */
export interface Confusion {
  readonly total: number
  readonly judged: number
  readonly correct: number
  readonly wrong: number
  readonly abstained: number
}

/** What one head did over one corpus at one threshold. */
export interface EvaluationReport {
  readonly kind: "standin/evaluate"
  readonly corpusHash: string
  readonly head: {
    readonly present: boolean
    readonly name: string | null
  }
  readonly threshold: number
  readonly prior: PriorStatement
  readonly violationLabel: string
  readonly confusion: Confusion
  readonly abstained: number
  readonly abstentionRate: number
  /** The subset of `abstained` the threshold withheld, rather than the head declining. */
  readonly withheld: number
  /** The primary metric, with abstentions counted wrong, and its answered-only column. */
  readonly macroRecall: MacroRecall
  /** The answered share, `macroRecall.coverage`, named where a gate reads it. */
  readonly coverage: number
  readonly labels: ReadonlyArray<LabelEvaluation>
  /** Per-item answers, so the promotion gate can bootstrap the paired difference. */
  readonly decisions: ReadonlyArray<Decision>
  readonly baseline: BaselineReport
  readonly note: string | null
}

/** Build a head from a persisted answer map. No model, and no fallback. */
export const headFromAnswers =
  (answers: AnswerMap): CorpusHead =>
  (item) => {
    const entry = answers[item.hash]
    if (entry === undefined) return undefined
    if (typeof entry === "string") return { label: entry }
    if (!isRecord(entry) || typeof entry["label"] !== "string") return undefined
    const probability = entry["probability"]
    if (typeof probability !== "number" || !Number.isFinite(probability)) {
      return { label: entry["label"] }
    }
    return { label: entry["label"], probability }
  }

const finiteOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback

/**
 * Score a head over a corpus.
 *
 * `threshold` is the probability below which an answer is withheld. That is not
 * an answer of "no" and it is not wrong: it joins the unlooked bucket, because a
 * head that was not confident enough to act has not made a claim to check. An
 * answer without a probability is never withheld -- a map head states a label,
 * not a confidence.
 *
 * No head means every item is unlooked, and the report says so. There is no
 * default head and no neutral answer: silence is the honest result.
 */
export const evaluate = ({
  items,
  head,
  threshold = 0.5,
  prior = OBSERVED_PRIOR,
  majorityLabel,
  source = OBSERVED_PRIOR_SOURCE,
  corpusHash = "",
  corpusPath,
  violationLabel = VIOLATION_LABEL,
  headName,
}: {
  readonly items: ReadonlyArray<CorpusItem>
  readonly head?: CorpusHead | undefined
  readonly threshold?: number
  readonly prior?: number
  readonly majorityLabel?: string | undefined
  readonly source?: string | undefined
  readonly corpusHash?: string | undefined
  readonly corpusPath?: string | undefined
  readonly violationLabel?: string
  readonly headName?: string | undefined
}): EvaluationReport => {
  const bar = finiteOr(threshold, 0.5)
  const counts = labelCounts(items)
  const labels = orderedLabels(counts)
  const statement = priorStatementOf(labels, counts, prior, majorityLabel, source)

  // Prior-over-empirical weights: one item of a rare label counts as much as the
  // ledger says that label is rare relative to this balanced corpus.
  const weightOf = (label: string): number => {
    const support = counts.get(label) ?? 0
    if (support === 0 || items.length === 0) return 0
    const empirical = support / items.length
    return empirical === 0 ? 0 : (statement.weights[label] ?? 0) / empirical
  }

  interface Accumulator {
    support: number
    predicted: number
    correct: number
    weightedTruth: number
    weightedPredicted: number
    weightedCorrect: number
  }
  const accumulators = new Map<string, Accumulator>()
  const accumulatorFor = (label: string): Accumulator => {
    const existing = accumulators.get(label)
    if (existing !== undefined) return existing
    const created: Accumulator = {
      support: 0,
      predicted: 0,
      correct: 0,
      weightedTruth: 0,
      weightedPredicted: 0,
      weightedCorrect: 0,
    }
    accumulators.set(label, created)
    return created
  }
  for (const label of labels) accumulatorFor(label)

  let correct = 0
  let wrong = 0
  let abstained = 0
  let withheld = 0
  const decisions: Array<Decision> = []

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    const group = item.group ?? "item/" + String(index)
    const accumulator = accumulatorFor(item.label)
    accumulator.support += 1
    const weight = weightOf(item.label)
    accumulator.weightedTruth += weight

    const answer = head?.(item)
    if (answer === undefined) {
      abstained += 1
      decisions.push({ hash: item.hash, label: item.label, predicted: null, group })
      continue
    }
    if (answer.probability !== undefined && Number.isFinite(answer.probability)) {
      if (answer.probability < bar) {
        withheld += 1
        abstained += 1
        decisions.push({ hash: item.hash, label: item.label, predicted: null, group })
        continue
      }
    }
    decisions.push({
      hash: item.hash,
      label: item.label,
      predicted: answer.label,
      group,
    })
    const predicted = accumulatorFor(answer.label)
    predicted.predicted += 1
    predicted.weightedPredicted += weight
    if (answer.label === item.label) {
      correct += 1
      accumulator.correct += 1
      accumulator.weightedCorrect += weight
    } else {
      wrong += 1
    }
  }

  const rows: Array<LabelEvaluation> = []
  for (const [label, accumulator] of accumulators) {
    rows.push({
      label,
      support: accumulator.support,
      predicted: accumulator.predicted,
      correct: accumulator.correct,
      precision:
        accumulator.predicted === 0 ? 0 : round(accumulator.correct / accumulator.predicted),
      recall: accumulator.support === 0 ? 0 : round(accumulator.correct / accumulator.support),
      priorWeightedPrecision:
        accumulator.weightedPredicted === 0
          ? 0
          : round(accumulator.weightedCorrect / accumulator.weightedPredicted),
      // Class reweighting cancels within a class, so this equals `recall` for a
      // label the corpus has support for. It is still the gate's number: the
      // balanced alternative would be a different metric wearing this name.
      priorWeightedRecall:
        accumulator.weightedTruth === 0
          ? 0
          : round(accumulator.weightedCorrect / accumulator.weightedTruth),
    })
  }

  const total = items.length
  const primary = macroRecall({
    labels: decisions.map((decision) => decision.label),
    predictions: decisions.map((decision) => decision.predicted),
  })
  return {
    kind: "standin/evaluate",
    corpusHash,
    head: { present: head !== undefined, name: head !== undefined ? (headName ?? null) : null },
    threshold: bar,
    prior: statement,
    violationLabel,
    confusion: {
      total,
      judged: total - abstained,
      correct,
      wrong,
      abstained,
    },
    abstained,
    abstentionRate: total === 0 ? 0 : abstained / total,
    withheld,
    macroRecall: primary,
    coverage: primary.coverage,
    labels: rows,
    decisions,
    baseline: baseline({ corpus: { items, corpusHash }, prior, majorityLabel, source, corpusPath }),
    note: head === undefined ? "no head: every item is unlooked" : null,
  }
}
