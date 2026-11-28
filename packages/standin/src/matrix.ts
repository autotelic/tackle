import { baseline, OBSERVED_PRIOR, type PriorStatement } from "./evaluate.ts"
import { featurise, featureNamesOf, featureSchemaHash } from "./features.ts"
import {
  diversity,
  diversityGate,
  forbidden,
  leaks,
  purity,
  recoverability,
  separability,
  type DiversityReport,
  type PurityRow,
  type SeparabilityReport,
  type Stump,
  type Table,
} from "./leak.ts"

/*
 * The matrix artifact: one corpus, featurised, with its leak audit in the same file.
 *
 * The numbers here are a floor. Nothing is trained and nothing is held out, so the stump
 * accuracy is an in-sample upper bound on what one threshold on one structural column can
 * do -- and the purity table says whether any of that is a leak rather than a signal.
 * The artifact names its own schema (`featureSchemaHash`) so a later head cannot be
 * scored against a matrix it was not built for.
 */

/** One item as the matrix reader sees it: the state is the only featurisable part. */
export interface MatrixItem {
  readonly state: unknown
  readonly label: string
}

/** A matrix item that also carries the generator's grouping key. */
export interface GroupedItem extends MatrixItem {
  readonly group?: string | undefined
}

/** Label support, so a matrix cannot be read as if it were balanced when it is not. */
export interface BalanceRow {
  readonly label: string
  readonly support: number
  readonly share: number
}

export interface MatrixReport {
  readonly kind: "standin/matrix"
  readonly corpus: string | null
  readonly corpusHash: string
  readonly featureSchemaHash: string
  /** `[rows, columns]`, the shape a learner would consume. */
  readonly shape: readonly [number, number]
  /** Non-finite values found while building the table. Zero is the only valid count. */
  readonly nan: number
  readonly balance: {
    readonly support: number
    readonly labels: ReadonlyArray<BalanceRow>
  }
  readonly purity: ReadonlyArray<PurityRow>
  readonly stump: Stump
  /** How much of the table varied. A gate that passes on a constant table proves nothing. */
  readonly diversity: DiversityReport
  /** Grouped, held-out stump scores; the second gate a corpus must pass. */
  readonly separability: SeparabilityReport
  /** The matrix's own leak count; the printed line's `leaks: n`. */
  readonly leaks: number
  readonly forbidden: ReadonlyArray<{ readonly feature: string; readonly token: string }>
  readonly prior: PriorStatement
  /** The constant-majority baseline both ways, for the comparison the pass asserts. */
  readonly baseline: {
    readonly priorWeightedAccuracy: number
    readonly balancedAccuracy: number
  }
}

const round = (value: number): number => Math.round(value * 1e12) / 1e12

/**
 * Build the table: the shared vocabulary, one row per item in corpus order, and labels.
 *
 * A row is the featurised state and nothing else. The label rides alongside because the
 * audit needs it; it never enters a row.
 */
export const tableOf = (items: ReadonlyArray<MatrixItem>): Table => {
  const rows = items.map((item) => featurise({ state: item.state }))
  const featureNames = featureNamesOf(rows)
  const columns = new Map(featureNames.map((name, column) => [name, column]))
  const matrix = rows.map((row) => {
    const values = new Array<number>(featureNames.length).fill(0)
    row.names.forEach((name, at) => {
      const column = columns.get(name)
      if (column !== undefined) values[column] = row.values[at] ?? 0
    })
    return values
  })
  return {
    featureNames,
    rows: matrix,
    labels: items.map((item) => item.label),
  }
}

/**
 * Grouped separability for one corpus.
 *
 * The group key comes from `provenance.group`. A corpus without one still gets a
 * report -- one group per item -- because a missing key is silence about the split,
 * not permission to read the label. The report says how many groups it saw, so a
 * caller can tell a grouped split from the per-item fallback.
 */
export const separabilityOf = (items: ReadonlyArray<GroupedItem>): SeparabilityReport => {
  const groups = items.map((item, index) => item.group ?? "item/" + String(index))
  return separability(tableOf(items), groups)
}

const nonFinite = (table: Table): number => {
  let count = 0
  for (const row of table.rows) {
    for (const value of row) if (!Number.isFinite(value)) count += 1
  }
  return count
}

const balanceOf = (labels: ReadonlyArray<string>): MatrixReport["balance"] => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  const rows = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([label, support]) => ({
      label,
      support,
      share: labels.length === 0 ? 0 : round(support / labels.length),
    }))
  return { support: labels.length, labels: rows }
}

/**
 * Audit one corpus.
 *
 * Every audit reads the same table the shape covers, so the leak count and the purity
 * rows cannot disagree about which columns were examined.
 */
export const matrixOf = ({
  items,
  corpusHash,
  corpusPath,
  prior = OBSERVED_PRIOR,
  majorityLabel,
}: {
  readonly items: ReadonlyArray<GroupedItem>
  readonly corpusHash: string
  readonly corpusPath?: string | undefined
  readonly prior?: number
  readonly majorityLabel?: string | undefined
}): MatrixReport => {
  const table = tableOf(items)
  const groups = items.map((item, index) => item.group ?? "item/" + String(index))
  const audit = purity(table)
  const priorBaseline = baseline({
    corpus: items.map((item) => ({
      hash: "",
      label: item.label,
      question: null,
      state: item.state,
    })),
    prior,
    majorityLabel,
  })
  return {
    kind: "standin/matrix",
    corpus: corpusPath ?? null,
    corpusHash,
    featureSchemaHash: featureSchemaHash(table.featureNames),
    shape: [table.rows.length, table.featureNames.length],
    nan: nonFinite(table),
    balance: balanceOf(table.labels),
    purity: audit,
    stump: recoverability(table),
    diversity: diversityGate(diversity(table)),
    separability: separability(table, groups),
    leaks: leaks(table).length,
    forbidden: forbidden(table),
    prior: priorBaseline.prior,
    baseline: {
      priorWeightedAccuracy: priorBaseline.priorWeightedAccuracy,
      balancedAccuracy: priorBaseline.balancedAccuracy,
    },
  }
}
