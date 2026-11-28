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
