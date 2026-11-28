import { corpusHashOf, itemHashOf } from "./evaluate.ts"
import { featureSchemaHash } from "./features.ts"
import {
  diversity,
  diversityGate,
  forbidden,
  leaks,
  purity,
  recoverability,
  type DiversityReport,
  type ForbiddenFinding,
  type PurityRow,
  type Stump,
  type Table,
} from "./leak.ts"
import { tableOf, type BalanceRow, type MatrixItem } from "./matrix.ts"

/*
 * The labelled natural set, read into the matrix table shape.
 *
 * `docs/standin/labelled/reversal-groups/2/labelled.jsonl` is a teacher's answers, not a
 * corpus with truth. It carries three labels; `already_named` is code-decidable, so the
 * pre-registration's labelable counts exclude it and so does this adapter. What remains is
 * the pilot: 178 rows over `one_thing` and `unrelated`, grouped by repository.
 *
 * The row's features are `featurise(state)` and nothing else. The label, the teacher's
 * `probabilities` and the `teacher` provenance are never passed to `featurise`, so a
 * feature cannot encode an answer even if the file is reshaped. That constraint is the
 * whole point of the adapter: the audit below says whether this state's structural
 * vocabulary can see anything at all.
 *
 * The labelled state is the `groups` stage (`stage`, `earlier`, `panel`), while the
 * synthetic corpus is the `single-path` atom shape. The featuriser is shape-generic for
 * exactly that reason: it derives paths from whatever state it is handed, so the natural
 * audit measures the question rather than reporting a vocabulary mismatch as a result.
 */

/** The two labels the pre-registration counts. `already_named` is code-decidable. */
export const LABELABLE_LABELS = ["one_thing", "unrelated"] as const

/** One label the adapter can hand to a head. */
export type LabelableLabel = (typeof LABELABLE_LABELS)[number]

const isLabelable = (label: string): label is LabelableLabel =>
  (LABELABLE_LABELS as ReadonlyArray<string>).includes(label)

/** One labelled row: the state is the only featurisable part, the rest is provenance. */
export interface NaturalItem extends MatrixItem {
  /** The file's `candidateId`, or a hash of the question and state when it is absent. */
  readonly id: string
  /** The fold key: the pre-registration groups by repository. */
  readonly repo: string
  readonly org: string
  readonly commit: string
}

/** A label that was left out of the pilot, and how many rows it took. */
export interface ExcludedLabel {
  readonly label: string
  readonly support: number
}

/** The labelled file, decoded: the labelable rows, the table, and what was skipped. */
export interface NaturalSet {
  readonly items: ReadonlyArray<NaturalItem>
  /** The matrix table: the shared vocabulary, one row per item, labels alongside. */
  readonly table: Table
  /** How many lines the file held, including the code-decidable ones. */
  readonly rows: number
  readonly excluded: ReadonlyArray<ExcludedLabel>
  readonly corpusHash: string
  readonly featureSchemaHash: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const stringField = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]
  return typeof value === "string" ? value : ""
}

const countsBy = (labels: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return counts
}

const round = (value: number): number => Math.round(value * 1e12) / 1e12

/** Label support in the matrix's own shape, so a pilot and a matrix read the same rows. */
export const balanceOf = (labels: ReadonlyArray<string>): ReadonlyArray<BalanceRow> =>
  [...countsBy(labels).entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([label, support]) => ({
      label,
      support,
      share: labels.length === 0 ? 0 : round(support / labels.length),
    }))

/**
 * Read the labelled JSONL defensively.
 *
 * A malformed line is skipped, never a finding: the file is an artifact of a labelling
 * pass, and the report names the corpus hash it actually read. A code-decidable label is
 * counted under `excluded` rather than dropped silently, so a reader can reconcile the
 * pilot's 178 with the file's 199.
 */
export const loadNatural = (text: string): NaturalSet => {
  const raw: Array<unknown> = []
  const items: Array<NaturalItem> = []
  const excluded = new Map<string, number>()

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
    if (!isLabelable(label)) {
      excluded.set(label, (excluded.get(label) ?? 0) + 1)
      continue
    }
    const state = parsed["state"]
    const question = parsed["question"]
    const candidateId = parsed["candidateId"]
    items.push({
      id:
        typeof candidateId === "string" && candidateId !== ""
          ? candidateId
          : itemHashOf({ question, state }),
      repo: stringField(parsed, "repo") || "unknown",
      org: stringField(parsed, "org"),
      commit: stringField(parsed, "commit"),
      label,
      state,
    })
  }

  const table = tableOf(items)
  return {
    items,
    table,
    rows: raw.length,
    excluded: [...excluded.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([label, support]) => ({ label, support })),
    corpusHash: corpusHashOf(raw),
    featureSchemaHash: featureSchemaHash(table.featureNames),
  }
}

const nonFinite = (table: Table): number => {
  let count = 0
  for (const row of table.rows) {
    for (const value of row) if (!Number.isFinite(value)) count += 1
  }
  return count
}

/** The leak and diversity block the pilot report carries beside its numbers. */
export interface NaturalAudit {
  readonly kind: "standin/natural-audit"
  readonly corpusHash: string
  readonly featureSchemaHash: string
  /** `[rows, columns]`, the shape a learner consumes. */
  readonly shape: readonly [number, number]
  /** Lines read from the file, and how many became table rows. */
  readonly rows: number
  readonly labelable: number
  readonly excluded: ReadonlyArray<ExcludedLabel>
  readonly balance: {
    readonly support: number
    readonly labels: ReadonlyArray<BalanceRow>
  }
  /** Non-finite values; zero is the only valid count. */
  readonly nan: number
  readonly purity: ReadonlyArray<PurityRow>
  /** The table's own leak count. A leak invalidates the pilot, not just the feature. */
  readonly leaks: number
  readonly forbidden: ReadonlyArray<ForbiddenFinding>
  /** The best single-feature split, fitted and scored in-sample: an upper bound. */
  readonly recoverability: Stump
  readonly diversity: DiversityReport
}

/**
 * Audit the labelable table with the existing leak checks.
 *
 * Every function is the one `matrix.ts` uses, so a pilot cannot be audited more loosely
 * than a matrix: purity, the forbidden-token scan, the in-sample stump and the diversity
 * gate all read the same table the pilot learns on.
 */
export const naturalAudit = (set: NaturalSet): NaturalAudit => ({
  kind: "standin/natural-audit",
  corpusHash: set.corpusHash,
  featureSchemaHash: set.featureSchemaHash,
  shape: [set.table.rows.length, set.table.featureNames.length],
  rows: set.rows,
  labelable: set.items.length,
  excluded: set.excluded,
  balance: {
    support: set.table.labels.length,
    labels: balanceOf(set.table.labels),
  },
  nan: nonFinite(set.table),
  purity: purity(set.table),
  leaks: leaks(set.table).length,
  forbidden: forbidden(set.table),
  recoverability: recoverability(set.table),
  diversity: diversityGate(diversity(set.table)),
})
