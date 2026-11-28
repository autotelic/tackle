/*
 * The three questions a feature matrix has to answer before anyone learns on it.
 *
 * 1. Can a single feature value read the label off? `purity` is the best a lookup table
 *    keyed on the feature can do. A perfect score on real support is a leak, not a signal:
 *    the label reached the feature through a name, a key or a copied string.
 * 2. Can a decision stump -- one feature, one threshold -- beat chance? `recoverability`
 *    is that number, fitted on the same table it is reported on, so it is an upper bound
 *    and not a measured generalisation.
 * 3. Does a feature name carry the answer? `forbidden` is a string check over the
 *    vocabulary, and it is deliberately blunt.
 *
 * Nothing here trains and nothing here holds state. Every function is a pure read of a
 * table, because the point of this pass is a number nobody has, not a model.
 */

/** A feature matrix: one row per item, one column per feature, and the row's label. */
export interface Table {
  readonly featureNames: ReadonlyArray<string>
  readonly rows: ReadonlyArray<ReadonlyArray<number>>
  readonly labels: ReadonlyArray<string>
}

/** One feature's purity: how much of the label a lookup on its value alone recovers. */
export interface PurityRow {
  readonly feature: string
  readonly purity: number
  /** How many distinct values the feature takes. One means it cannot split at all. */
  readonly values: number
  readonly leak: boolean
}

/** The best single-feature, single-threshold split on the table. */
export interface Stump {
  /** The winning column, or null when no split was possible. */
  readonly feature: string | null
  /** The winning threshold; a row goes left when its value is at or below it. */
  readonly threshold: number | null
  readonly accuracy: number
  readonly balanced: number
  readonly correct: number
}

/** One banned token found in one feature name. */
export interface ForbiddenFinding {
  readonly feature: string
  readonly token: string
}

/** One feature's spread: how many values it takes, and whether it takes only one. */
export interface DiversityRow {
  readonly feature: string
  readonly values: number
  readonly constant: boolean
}

/**
 * The diversity gate's summary.
 *
 * A matrix where most columns are constant cannot fail a separability gate: a
 * constant column has nothing to split, so a stump fitted on it is the constant
 * predictor and scores exactly chance. That pass is the same lie as a quiet rule, so
 * this gate reports how much of the table varied before anyone reads the other one.
 */
export interface DiversityReport {
  readonly varying: number
  readonly constant: number
  readonly share: number
  readonly gate: "pass" | "fail"
}

/** Twelve places, so a ratio persists as 0.5 and not 0.49999999999999994. */
const round = (value: number): number => Math.round(value * 1e12) / 1e12

const countsBy = (labels: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return counts
}

/** The majority label of a multiset, ties broken by name so two runs agree. */
const majorityOf = (counts: ReadonlyMap<string, number>): string | null => {
  let best: string | null = null
  let bestCount = -1
  for (const [label, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== null && label < best)) {
      best = label
      bestCount = count
    }
  }
  return best
}

/** Mean per-class recall: the number a balanced corpus makes honest. */
const balancedOf = (labels: ReadonlyArray<string>, predictions: ReadonlyArray<string>): number => {
  const support = countsBy(labels)
  const correct = new Map<string, number>()
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index]
    const predicted = predictions[index]
    if (label === undefined || predicted === undefined) continue
    if (predicted === label) correct.set(label, (correct.get(label) ?? 0) + 1)
  }
  let total = 0
  let seen = 0
  for (const [label, count] of support) {
    if (count === 0) continue
    total += (correct.get(label) ?? 0) / count
    seen += 1
  }
  return seen === 0 ? 0 : round(total / seen)
}

/**
 * The purity of every feature, and whether it is a leak.
 *
 * A feature is a leak only when it is perfect *and* every class has at least two items:
 * a perfect split of a single item is a coincidence, not a channel. A leak is reported
 * rather than thrown, because a matrix is a report; the caller asserts on the count.
 */
export const purity = (table: Table): ReadonlyArray<PurityRow> => {
  const support = countsBy(table.labels)
  let minimumSupport = Number.POSITIVE_INFINITY
  for (const count of support.values()) minimumSupport = Math.min(minimumSupport, count)
  if (support.size === 0) minimumSupport = 0
  const rows = table.rows.length

  return table.featureNames.map((feature, column) => {
    const groups = new Map<number, Map<string, number>>()
    for (let index = 0; index < rows; index += 1) {
      const value = table.rows[index]?.[column]
      const label = table.labels[index]
      if (value === undefined || label === undefined) continue
      const group = groups.get(value) ?? new Map<string, number>()
      group.set(label, (group.get(label) ?? 0) + 1)
      groups.set(value, group)
    }
    let correct = 0
    for (const group of groups.values()) {
      let best = 0
      for (const count of group.values()) best = Math.max(best, count)
      correct += best
    }
    const score = rows === 0 ? 0 : round(correct / rows)
    return {
      feature,
      purity: score,
      values: groups.size,
      leak: score === 1 && minimumSupport >= 2,
    }
  })
}

/** Every feature whose purity is a leak. Empty is the only acceptable answer. */
export const leaks = (table: Table): ReadonlyArray<PurityRow> =>
  purity(table).filter((row) => row.leak)

const uniqueValues = (table: Table, column: number): ReadonlyArray<number> => {
  const values = new Set<number>()
  for (const row of table.rows) {
    const value = row[column]
    if (value !== undefined && Number.isFinite(value)) values.add(value)
  }
  return [...values].sort((left, right) => left - right)
}

/**
 * The accuracy of a decision stump, fitted and scored on the same table.
 *
 * Each column is tried at every midpoint between its distinct values, with the majority
 * label on each side. This is the leak test's second pair of eyes: purity catches a
 * feature that *is* the label, and a stump catches a feature that orders it. Both are
 * fitted in-sample, so neither is a claim about generalisation -- only about whether the
 * label is recoverable from what the matrix shows.
 */
export const recoverability = (table: Table): Stump => {
  const rows = table.rows.length
  const labels = table.labels
  let best: Stump = {
    feature: null,
    threshold: null,
    accuracy: 0,
    balanced: 0,
    correct: 0,
  }
  if (rows === 0) return best

  // A stump that cannot split is still a stump: the constant-majority predictor.
  const overall = countsBy(labels)
  const constantLabel = majorityOf(overall)
  const constantPredictions = labels.map(() => constantLabel ?? "")
  const constantCorrect = constantLabel === null ? 0 : (overall.get(constantLabel) ?? 0)
  best = {
    feature: null,
    threshold: null,
    accuracy: round(constantCorrect / rows),
    balanced: balancedOf(labels, constantPredictions),
    correct: constantCorrect,
  }

  table.featureNames.forEach((feature, column) => {
    const values = uniqueValues(table, column)
    for (let index = 0; index + 1 < values.length; index += 1) {
      const left = values[index]
      const right = values[index + 1]
      if (left === undefined || right === undefined) continue
      const threshold = (left + right) / 2
      const leftCounts = new Map<string, number>()
      const rightCounts = new Map<string, number>()
      const leftIndexes: Array<number> = []
      const rightIndexes: Array<number> = []
      for (let row = 0; row < rows; row += 1) {
        const value = table.rows[row]?.[column]
        const label = labels[row]
        if (value === undefined || label === undefined) continue
        const side = value <= threshold ? leftCounts : rightCounts
        side.set(label, (side.get(label) ?? 0) + 1)
        if (value <= threshold) leftIndexes.push(row)
        else rightIndexes.push(row)
      }
      const leftLabel = majorityOf(leftCounts)
      const rightLabel = majorityOf(rightCounts)
      let correct = 0
      for (const row of leftIndexes) if (labels[row] === leftLabel) correct += 1
      for (const row of rightIndexes) if (labels[row] === rightLabel) correct += 1
      const predictions = labels.map((label, row) =>
        (table.rows[row]?.[column] ?? Number.NEGATIVE_INFINITY) <= threshold
          ? (leftLabel ?? label)
          : (rightLabel ?? label),
      )
      const accuracy = round(correct / rows)
      if (accuracy > best.accuracy) {
        best = {
          feature,
          threshold,
          accuracy,
          balanced: balancedOf(labels, predictions),
          correct,
        }
      }
    }
  })
  return best
}

/** The share of features that must take at least two values for the table to be read. */
export const DIVERSITY_FLOOR = 0.7

/**
 * Per feature, the number of distinct values it takes and whether it is constant.
 *
 * A feature that never varies is not evidence about a corpus; it is evidence that the
 * generator emitted one shape. Counting the values is enough -- no feature here is a
 * continuous measurement whose distinct-value count is an artifact of rounding.
 */
export const diversity = (table: Table): ReadonlyArray<DiversityRow> => {
  const rows = table.rows.length
  return table.featureNames.map((feature, column) => {
    const values = new Set<number>()
    for (let index = 0; index < rows; index += 1) {
      const value = table.rows[index]?.[column]
      if (value !== undefined) values.add(value)
    }
    return { feature, values: values.size, constant: values.size <= 1 }
  })
}

const familyOf = (feature: string): string => {
  const dot = feature.indexOf(".")
  return dot === -1 ? feature : feature.slice(0, dot)
}

/**
 * The diversity gate: enough columns vary, and every feature family varies somewhere.
 *
 * The second clause is the one that catches a corpus which is varied overall because a
 * single family was, while `atoms`, `site` or `helper` was emitted as a constant.
 */
export const diversityGate = (rows: ReadonlyArray<DiversityRow>): DiversityReport => {
  const varying = rows.filter((row) => !row.constant).length
  const constant = rows.length - varying
  const share = rows.length === 0 ? 0 : round(varying / rows.length)
  const families = new Map<string, boolean>()
  for (const row of rows) {
    const family = familyOf(row.feature)
    families.set(family, (families.get(family) ?? false) || !row.constant)
  }
  const everyFamilyVaries = families.size > 0 && [...families.values()].every((varies) => varies)
  return {
    varying,
    constant,
    share,
    gate: share >= DIVERSITY_FLOOR && everyFamilyVaries ? "pass" : "fail",
  }
}

/**
 * The out-of-fold balanced accuracy above which one feature is a signature, not a signal.
 *
 * A balanced corpus makes chance 0.50. Five points of slack is the most a structural
 * feature is allowed to beat it by after the groups are held out; anything above that
 * means the generator left the label in the shape. The gate is deliberately blunt, like
 * `forbidden`: a feature that is merely correlated is still a feature a head will learn.
 */
export const SEPARABILITY_LIMIT = 0.55

/** One feature's grouped, held-out score. */
export interface SeparabilityRow {
  readonly feature: string
  readonly balanced: number
}

/** The separability audit: every feature, the top five, and the gate's verdict. */
export interface SeparabilityReport {
  /** How many grouped folds the table was split into (at most ten). */
  readonly folds: number
  /** How many distinct `provenance.group` values the split saw. */
  readonly groups: number
  /** Every feature, ordered by out-of-fold balanced accuracy, highest first. */
  readonly features: ReadonlyArray<SeparabilityRow>
  /** The five features a reader should look at first. */
  readonly top: ReadonlyArray<SeparabilityRow>
  readonly gate: "pass" | "fail"
}

/** One fold's fitted stump: the threshold, and the majority label on each side. */
type Fit = {
  readonly threshold: number | null
  readonly left: string | null
  readonly right: string | null
}

/**
 * Fit one feature's stump on a training subset by balanced accuracy.
 *
 * Balanced, not raw: the corpus is 40/80 on the two rule labels because `near_miss` is a
 * recipe for the majority label. Fitting on raw accuracy would let a stump ignore the
 * minority class and still look good on the rows it was fitted to. If no threshold exists,
 * the fit is the constant-majority predictor and carries no split.
 */
const fitStump = (table: Table, column: number, indexes: ReadonlyArray<number>): Fit => {
  const labels = indexes.map((index) => table.labels[index] ?? "")
  const values = indexes.map((index) => table.rows[index]?.[column])
  const finite = [
    ...new Set(
      values.filter((value): value is number => value !== undefined && Number.isFinite(value)),
    ),
  ].sort((left, right) => left - right)

  const constant = majorityOf(countsBy(labels))
  const constantPredictions = labels.map(() => constant ?? "")
  let best: Fit = { threshold: null, left: constant, right: constant }
  let bestScore = balancedOf(labels, constantPredictions)

  for (let index = 0; index + 1 < finite.length; index += 1) {
    const leftValue = finite[index]
    const rightValue = finite[index + 1]
    if (leftValue === undefined || rightValue === undefined) continue
    const threshold = (leftValue + rightValue) / 2
    const leftCounts = new Map<string, number>()
    const rightCounts = new Map<string, number>()
    for (let at = 0; at < indexes.length; at += 1) {
      const value = values[at]
      const label = labels[at] ?? ""
      if (value === undefined || !Number.isFinite(value)) continue
      const side = value <= threshold ? leftCounts : rightCounts
      side.set(label, (side.get(label) ?? 0) + 1)
    }
    const left = majorityOf(leftCounts)
    const right = majorityOf(rightCounts)
    const predictions = values.map((value, at) => {
      const fallback = labels[at] ?? ""
      if (value === undefined || !Number.isFinite(value)) return left ?? right ?? fallback
      return value <= threshold ? (left ?? fallback) : (right ?? fallback)
    })
    const score = balancedOf(labels, predictions)
    if (score > bestScore) {
      bestScore = score
      best = { threshold, left, right }
    }
  }
  return best
}

/**
 * Every feature's out-of-fold balanced accuracy, under ten-fold grouped cross-validation.
 *
 * `recoverability` fits and scores on the same rows, so it is an upper bound and a
 * coincidence can look like a signal. This holds out whole `provenance.group` values:
 * a feature that reads the label only because the generator used one shape for one
 * family scores at chance on the groups it did not see. The group assignment is sorted
 * and deterministic, so two runs over one corpus report the same folds.
 *
 * A group that appears once (the committed corpus has several) is its own held-out
 * observation. That is intentional: the unit of leakage is the recipe, and a singleton
 * recipe still must not predict its own label.
 *
 * @param table - the feature matrix, one row per item.
 * @param groups - the group key for each row, from `provenance.group`.
 * @returns every feature's score, the top five, and whether every score is at or below
 *   `SEPARABILITY_LIMIT`.
 */
export const separability = (table: Table, groups: ReadonlyArray<string>): SeparabilityReport => {
  const rowCount = table.rows.length
  const groupOf = (index: number): string => groups[index] ?? "item/" + String(index)
  const unique = [...new Set(table.rows.map((_, index) => groupOf(index)))].sort((left, right) =>
    left.localeCompare(right),
  )
  const folds = Math.min(10, Math.max(1, unique.length))
  const foldOf = new Map<string, number>()
  unique.forEach((group, index) => foldOf.set(group, index % folds))

  const members: Array<Array<number>> = Array.from({ length: folds }, () => [])
  for (let index = 0; index < rowCount; index += 1) {
    const fold = foldOf.get(groupOf(index)) ?? 0
    members[fold]?.push(index)
  }

  const features = table.featureNames.map((feature, column) => {
    const predictions: Array<string> = Array.from({ length: rowCount }, () => "")
    for (let fold = 0; fold < folds; fold += 1) {
      const test = members[fold] ?? []
      if (test.length === 0) continue
      const train: Array<number> = []
      for (let other = 0; other < folds; other += 1) {
        if (other === fold) continue
        for (const index of members[other] ?? []) train.push(index)
      }
      const fit = fitStump(table, column, train)
      for (const index of test) {
        const value = table.rows[index]?.[column]
        const label = table.labels[index] ?? ""
        if (fit.threshold === null || value === undefined || !Number.isFinite(value)) {
          predictions[index] = fit.left ?? label
          continue
        }
        predictions[index] = value <= fit.threshold ? (fit.left ?? label) : (fit.right ?? label)
      }
    }
    return { feature, balanced: balancedOf(table.labels, predictions) }
  })

  const ordered = [...features].sort(
    (left, right) => right.balanced - left.balanced || left.feature.localeCompare(right.feature),
  )
  return {
    folds,
    groups: unique.length,
    features: ordered,
    top: ordered.slice(0, 5),
    gate: ordered.every((row) => row.balanced <= SEPARABILITY_LIMIT) ? "pass" : "fail",
  }
}

/**
 * Tokens no feature name may contain.
 *
 * `label` and `identity` are the two words this package uses for the answer; any token
 * from the label set is a third. Splitting on non-alphanumerics means `legitimate_local`
 * bans `legitimate` and `local`, not just the joined spelling.
 */
export const forbiddenTokens = (labelSet: ReadonlyArray<string>): ReadonlyArray<string> => {
  const tokens = new Set<string>(["label", "identity", "identity_kind"])
  for (const label of labelSet) {
    for (const token of label.toLowerCase().split(/[^a-z0-9]+/)) {
      if (token.length >= 3) tokens.add(token)
    }
  }
  return [...tokens].sort((left, right) => left.localeCompare(right))
}

/**
 * Every feature name that carries a banned token.
 *
 * A blunt substring check on purpose: a name that merely mentions the label is already a
 * design error, because the next reader will believe the column. Empty means clean.
 */
export const forbidden = (table: Table): ReadonlyArray<ForbiddenFinding> => {
  const tokens = forbiddenTokens(table.labels)
  const findings: Array<ForbiddenFinding> = []
  for (const feature of table.featureNames) {
    const name = feature.toLowerCase()
    for (const token of tokens) {
      if (name.includes(token)) findings.push({ feature, token })
    }
  }
  return findings
}
