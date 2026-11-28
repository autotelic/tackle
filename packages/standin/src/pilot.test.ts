import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { loadNatural, naturalAudit, type NaturalAudit } from "./natural.ts"
import { PILOT_ARMS, pilotOf, type ArmMetrics, type PilotReport } from "./pilot.ts"
import type { Table } from "./leak.ts"

/*
 * The pilot's five promises, each with a table that would break it if the promise were
 * only a comment.
 *
 * The fixtures are tables, not corpora: a separable table proves the trainer learns, a
 * constant one proves the prior wins when nothing varies, and a table with a single-label
 * repository proves the fold refuses instead of throwing. The real labelled file is read
 * once, for the two claims that are about it: the adapter's labelable counts, and that no
 * single feature reconstructs the teacher's label.
 */

const labelledPath = fileURLToPath(
  new URL("../../../docs/standin/labelled/reversal-groups/2/labelled.jsonl", import.meta.url),
)

/** A balanced ten-row repository: five `one_thing`, five `unrelated`, in that order. */
const plainRepo = (repo: string, x: number, variant = 0): FixtureRow[] =>
  Array.from({ length: 10 }, (_, index) => {
    const label = index % 2 === 0 ? "one_thing" : "unrelated"
    return {
      repo,
      label,
      // The `variant` term keeps repositories distinct without changing the label's side.
      // No index term: a fixture that calls itself constant has to be constant.
      row: [x + variant * 0.001],
    }
  })

interface FixtureRow {
  readonly repo: string
  readonly label: string
  readonly row: ReadonlyArray<number>
}

const tableOf = (fixture: ReadonlyArray<FixtureRow>, featureNames = ["x"]): Table => ({
  featureNames,
  rows: fixture.map((entry) => entry.row),
  labels: fixture.map((entry) => entry.label),
})

const groupsOf = (fixture: ReadonlyArray<FixtureRow>): ReadonlyArray<string> =>
  fixture.map((entry) => entry.repo)

/** A table whose one feature flips sign exactly with the label, per repository. */
const separable = (repoCount: number): ReadonlyArray<FixtureRow> =>
  Array.from({ length: repoCount }, (_, repo) =>
    plainRepo("repo/" + String(repo), 0).map((entry) => ({
      ...entry,
      row: [entry.label === "unrelated" ? 1 : -1],
    })),
  ).flat()

/** A table where the only feature never moves, so every arm is the training majority. */
const constant = (repoCount: number): ReadonlyArray<FixtureRow> =>
  Array.from({ length: repoCount }, (_, repo) => plainRepo("repo/" + String(repo), 0)).flat()

/** The first repository carries one label only: its fold cannot be scored. */
const missingLabel = (): ReadonlyArray<FixtureRow> => [
  ...Array.from({ length: 6 }, (_, index) => ({
    repo: "repo/lopsided",
    label: "one_thing",
    row: [index * 0.01],
  })),
  ...plainRepo("repo/a", 1, 1),
  ...plainRepo("repo/b", 1, 2),
  ...plainRepo("repo/c", 1, 3),
]

const metrics = (report: PilotReport, arm: (typeof PILOT_ARMS)[number]): ArmMetrics =>
  report.pooled[arm]

describe("the pilot is deterministic", () => {
  test("two runs over the labelled file are byte-identical", () => {
    const set = loadNatural(readFileSync(labelledPath, "utf8"))
    const audit = naturalAudit(set)
    const groups = set.items.map((item) => item.repo)
    const first = pilotOf({ table: set.table, groups, leak: audit })
    const second = pilotOf({ table: set.table, groups, leak: audit })
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  test("two runs over a separable table are byte-identical", () => {
    const fixture = separable(6)
    const first = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })
    const second = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })
})

describe("a fold with a missing label refuses, it does not crash", () => {
  test("the single-label repository is insufficient_data and the rest still score", () => {
    const fixture = missingLabel()
    const report = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })
    const lopsided = report.folds.find((fold) => fold.repo === "repo/lopsided")
    expect(lopsided?.status).toBe("insufficient_data")
    expect(lopsided?.reason).toContain("unrelated")
    expect(report.folds.filter((fold) => fold.status === "scored")).toHaveLength(3)
    // Every row is still scored out of fold, so the pooled support is the whole table.
    expect(report.pooled.support).toBe(fixture.length)
    expect(report.pooled.scoredFolds).toBe(3)
    expect(report.pooled.folds).toBe(4)
  })

  test("a table with one repository cannot fit anything, and says so", () => {
    const fixture = plainRepo("repo/solo", 0)
    const report = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })
    expect(report.folds[0]?.status).toBe("insufficient_data")
    // The fixture's one column is constant, so the instrument fails before the
    // single fold does: `insufficient_data` is the honest verdict for both reasons.
    expect(report.verdict.verdict).toBe("insufficient_data")
  })
})

describe("the trainer works when there is something to learn", () => {
  test("a separable table makes the linear arm beat the prior on every fold", () => {
    const fixture = separable(6)
    const report = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })

    expect(metrics(report, "prior").macroRecall).toBe(0.5)
    expect(metrics(report, "linear").macroRecall).toBe(1)
    expect(metrics(report, "linear").macroRecall - metrics(report, "prior").macroRecall).toBe(0.5)
    expect(metrics(report, "linear").minorityRecall).toBe(1)
    expect(metrics(report, "linear").coverage).toBe(1)
    for (const fold of report.folds) {
      expect(fold.arms.linear.macroRecall).toBeGreaterThan(fold.arms.prior.macroRecall)
    }
    expect(report.verdict.signal.failures).toHaveLength(0)
    expect(report.verdict.verdict).toBe("sufficient_signal")
    // A judgement is a measurement; none of these numbers promotes a head.
    expect(report.verdict.promote).toBe(false)
    expect(report.verdict.clearedGate).toBeNull()
  })
})

describe("a constant table is a broken instrument", () => {
  test("the diversity gate fails and the verdict says so instead of reading the arms", () => {
    const fixture = constant(6)
    const report = pilotOf({ table: tableOf(fixture), groups: groupsOf(fixture) })
    const prior = metrics(report, "prior")

    // The arms still report the prior -- they cannot do anything else -- but the
    // verdict refuses the table rather than presenting 0.5 as a measurement.
    expect(prior.macroRecall).toBe(0.5)
    for (const arm of PILOT_ARMS) expect(metrics(report, arm)).toEqual(prior)
    expect(report.verdict.columns.varying).toBe(0)
    expect(report.verdict.columns.gate).toBe("fail")
    expect(report.verdict.verdict).toBe("insufficient_data")
    expect(report.verdict.reasons.join(" ")).toContain("feature columns vary")
    expect(report.verdict.promote).toBe(false)
  })
})

describe("the labelled file cannot leak its label through a feature", () => {
  test("the adapter reads 178 labelable rows and skips the decidable label", () => {
    const set = loadNatural(readFileSync(labelledPath, "utf8"))
    const audit = naturalAudit(set)
    expect(set.rows).toBe(199)
    expect(set.items).toHaveLength(178)
    expect(set.table.rows).toHaveLength(178)
    // The vocabulary is path-derived, so it is exactly the union of the rows' paths.
    expect(set.table.featureNames.length).toBeGreaterThan(0)
    expect(set.table.rows.every((row) => row.length === set.table.featureNames.length)).toBe(true)
    expect(set.excluded).toEqual([{ label: "already_named", support: 21 }])
    const support = Object.fromEntries(audit.balance.labels.map((row) => [row.label, row.support]))
    expect(support).toEqual({ one_thing: 120, unrelated: 58 })
  })

  test("no single feature reconstructs the label", () => {
    const audit: NaturalAudit = naturalAudit(loadNatural(readFileSync(labelledPath, "utf8")))
    expect(audit.leaks).toBe(0)
    expect(audit.purity).toHaveLength(audit.shape[1])
    for (const row of audit.purity) expect(row.purity).toBeLessThan(1)
    expect(audit.forbidden).toEqual([])
    expect(audit.nan).toBe(0)
  })

  test("the structural vocabulary varies on the natural state shape", () => {
    const audit: NaturalAudit = naturalAudit(loadNatural(readFileSync(labelledPath, "utf8")))
    // The first featuriser was written for `atoms` and left all 62 columns constant
    // on `stage`/`earlier`/`panel`. This is the regression guard for that mismatch.
    expect(audit.shape[1]).toBeGreaterThan(0)
    expect(audit.diversity.varying).toBeGreaterThanOrEqual(Math.ceil(audit.shape[1] * 0.7))
    expect(audit.diversity.gate).toBe("pass")
  })
})
