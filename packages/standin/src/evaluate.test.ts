import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { describe, expect, test } from "vitest"
import {
  baseline,
  brierSkill,
  evaluate,
  headFromAnswers,
  insufficientData,
  loadCorpus,
  macroRecall,
  pairedBootstrap,
  type CorpusHead,
  type DecisionTable,
  type EvaluationReport,
} from "./evaluate.ts"

const corpusText = readFileSync(
  fileURLToPath(new URL("../../joggle/testdata/single-path-corpus.jsonl", import.meta.url)),
  "utf8",
)
const corpus = loadCorpus(corpusText)
const promote = fileURLToPath(new URL("../scripts/promote.mjs", import.meta.url))
const items = corpus.items

const labelRow = <Row extends { readonly label: string }>(
  report: { readonly labels: ReadonlyArray<Row> },
  label: string,
): Row | undefined => report.labels.find((row) => row.label === label)

/** Run the gate over two temp artifacts and hand back what a terminal would show. */
const gate = (verification: unknown, head: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), "standin-promote-"))
  const verificationPath = join(dir, "verification.json")
  const headPath = join(dir, "head.json")
  writeFileSync(verificationPath, JSON.stringify(verification))
  writeFileSync(headPath, JSON.stringify(head))
  return spawnSync(
    process.execPath,
    [promote, "--verification", verificationPath, "--head", headPath],
    { encoding: "utf8" },
  )
}

const runWith = (verification: unknown, headPath?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "standin-gate-"))
  const verificationPath = join(dir, "verification.json")
  writeFileSync(verificationPath, JSON.stringify(verification))
  const args =
    headPath === undefined
      ? [promote, "--verification", verificationPath]
      : [promote, "--verification", verificationPath, "--head", headPath]
  return spawnSync(process.execPath, args, { encoding: "utf8" })
}

const manifest = (hash: string) => ({
  kind: "standin/head-manifest",
  name: "fixture",
  corpusHash: hash,
})

const reportFor = (head: CorpusHead | undefined): EvaluationReport =>
  evaluate({
    items,
    corpusHash: corpus.corpusHash,
    head,
    threshold: 0.5,
    prior: 0.85,
    majorityLabel: "legitimate_local",
  })

describe("the balanced corpus, weighted the way the ledger is", () => {
  test("the constant-majority predictor is 0.85 prior-weighted and 0.50 balanced", () => {
    const report = baseline({ corpus, prior: 0.85 })

    // The hash is the committed split's, not a subset.
    expect(report.corpusHash).toBe("3a04271c51e9fba0")
    expect(report.support).toBe(120)

    // Two numbers, two names. A balanced corpus says 0.50; the ledger says 0.85.
    expect(report.priorWeightedAccuracy).toBeCloseTo(0.85)
    expect(report.balancedAccuracy).toBeCloseTo(0.5)

    const majority = report.labels.find((row) => row.majority)
    expect(majority?.label).toBe("legitimate_local")
    // `near_miss` is a legitimate-local recipe, so the rule labels are 40/80.
    expect(majority?.support).toBe(80)
    expect(majority?.priorWeightedAccuracy).toBeCloseTo(0.85)

    const violation = report.labels.find((row) => row.label === "reimplements")
    expect(violation?.support).toBe(40)
    expect(violation?.constantAccuracy).toBe(0)
    expect(violation?.priorWeightedAccuracy).toBe(0)
    // Every label's balanced share is 1/labels, the other number by name.
    expect(violation?.balancedAccuracy).toBeCloseTo(0.5)
  })
})

describe("the head that only learned the majority", () => {
  test("has no recall on the violation label and the gate refuses it", () => {
    const head: CorpusHead = () => ({ label: "legitimate_local" })
    const report = reportFor(head)

    expect(labelRow(report, "reimplements")?.priorWeightedRecall).toBe(0)
    expect(report.confusion.correct).toBe(80)
    expect(report.confusion.wrong).toBe(40)
    expect(report.confusion.abstained).toBe(0)
    // It is the prior, so its macro recall is the prior's: 1/K over the two labels.
    expect(report.macroRecall.recall).toBeCloseTo(0.5)
    expect(report.macroRecall.chance).toBeCloseTo(0.5)

    const result = gate(report, manifest(report.corpusHash))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("below-margin")
    expect(result.stdout).toContain("macro recall 0.50 vs prior 0.50")
  })
})

describe("a fixture head with no model at all", () => {
  test("answers 80 of 120 correctly, clears the prior by a measured margin, and is promoted", () => {
    // The map is the head: every violation item, half the legitimate items, and a
    // wrong answer for the rest. No model and no probability are involved.
    const answers: Record<string, string> = {}
    let legitimate = 0
    for (const item of items) {
      if (item.label === "reimplements") {
        answers[item.hash] = "reimplements"
        continue
      }
      legitimate += 1
      answers[item.hash] = legitimate <= 40 ? "legitimate_local" : "reimplements"
    }
    const report = reportFor(headFromAnswers(answers))

    expect(report.confusion.correct).toBe(80)
    expect(report.confusion.abstained).toBe(0)
    // Macro recall over both labels: 1.00 on reimplements, 0.50 on legitimate_local.
    expect(report.macroRecall.recall).toBeCloseTo(0.75)
    expect(report.macroRecall.recallExcludingAbstentions).toBeCloseTo(0.75)
    const recall = labelRow(report, "reimplements")?.priorWeightedRecall ?? 0
    const baselineRecall = labelRow(report.baseline, "reimplements")?.priorWeightedRecall ?? 0
    expect(recall).toBe(1)
    expect(recall).toBeGreaterThan(baselineRecall)

    const result = gate(report, manifest(report.corpusHash))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("promote: promote")
    expect(result.stdout).toContain("macro recall 0.75 vs prior 0.50")
  })
})

describe("abstention is unlooked, not wrong", () => {
  test("every item is in the abstained bucket and the gate refuses on coverage", () => {
    const head: CorpusHead = () => undefined
    const report = reportFor(head)

    expect(report.confusion.total).toBe(120)
    expect(report.confusion.correct).toBe(0)
    expect(report.confusion.wrong).toBe(0)
    expect(report.confusion.abstained).toBe(120)
    expect(report.confusion.judged).toBe(0)
    expect(report.confusion.correct + report.confusion.wrong + report.confusion.abstained).toBe(
      report.confusion.total,
    )

    const result = gate(report, manifest(report.corpusHash))
    expect(result.status).not.toBe(0)
    // The coverage floor fires before recall: an unlooked item is not a wrong answer,
    // and the gate must not report it as one.
    expect(result.stdout).toContain("coverage-below-floor")
    expect(result.stdout).not.toContain("below-margin")
  })

  test("no head at all says every item is unlooked", () => {
    const report = reportFor(undefined)
    expect(report.head.present).toBe(false)
    expect(report.note).toBe("no head: every item is unlooked")
    expect(report.confusion.abstained).toBe(120)
  })
})

describe("the gate is the exit code", () => {
  test("with no --head it refuses and names the reason", () => {
    const result = runWith(reportFor(undefined), undefined)
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("no-head-manifest")
    expect(result.stdout).toContain("no head manifest")
  })

  test("a verification from another corpus is refused before either number is read", () => {
    const report = { ...reportFor(undefined), corpusHash: "0000000000000000" }
    const result = gate(report, manifest(corpus.corpusHash))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("corpus-hash-mismatch")
    expect(result.stdout).toContain("0000000000000000")
  })
})

const FIXTURE_HASH = "f1xture000000000"

/** A grouped grid: `groups` groups, each holding the same labels. */
const grid = (groups: number, perGroupA: number, perGroupB: number) => {
  const labels: Array<string> = []
  const groupNames: Array<string> = []
  for (let group = 0; group < groups; group += 1) {
    for (let at = 0; at < perGroupA; at += 1) {
      labels.push("a")
      groupNames.push("g" + String(group))
    }
    for (let at = 0; at < perGroupB; at += 1) {
      labels.push("b")
      groupNames.push("g" + String(group))
    }
  }
  return { labels, groups: groupNames }
}

/** The persisted verification shape the promotion gate reads. */
const verificationOf = (
  fixture: { readonly labels: ReadonlyArray<string>; readonly groups: ReadonlyArray<string> },
  predictions: ReadonlyArray<string | null>,
  majorityLabel = "b",
) => {
  let correct = 0
  let wrong = 0
  let abstained = 0
  for (let index = 0; index < fixture.labels.length; index += 1) {
    const predicted = predictions[index]
    if (predicted === null || predicted === undefined) abstained += 1
    else if (predicted === fixture.labels[index]) correct += 1
    else wrong += 1
  }
  return {
    kind: "standin/evaluate",
    corpusHash: FIXTURE_HASH,
    prior: { majority: 0.5, majorityLabel, source: "fixture", weights: {} },
    confusion: {
      total: fixture.labels.length,
      judged: fixture.labels.length - abstained,
      correct,
      wrong,
      abstained,
    },
    abstained,
    decisions: fixture.labels.map((label, index) => ({
      hash: "h" + String(index),
      label,
      predicted: predictions[index] ?? null,
      group: fixture.groups[index] ?? "item/" + String(index),
    })),
  }
}

const fixtureHead = { kind: "standin/head-manifest", name: "fixture", corpusHash: FIXTURE_HASH }

const runFixture = (verification: unknown) => gate(verification, fixtureHead)

describe("macro recall counts an abstention as wrong", () => {
  const table: DecisionTable = {
    labels: ["a", "a", "b", "b"],
    predictions: ["a", null, "b", "b"],
  }

  test("the primary column counts the unanswered item in its label's denominator", () => {
    const report = macroRecall(table)
    // Recall is (0.5 + 1) / 2, not (1 + 1) / 2: the abstention is a miss on `a`.
    expect(report.recall).toBeCloseTo(0.75)
    expect(report.recallExcludingAbstentions).toBeCloseTo(1)
    expect(report.coverage).toBeCloseTo(0.75)
    expect(report.answered).toBe(3)
    expect(report.chance).toBeCloseTo(0.5)
  })

  test("the excluded-denominator column differs, and a fully abstaining model scores zero", () => {
    expect(macroRecall(table).recallExcludingAbstentions).not.toBe(macroRecall(table).recall)
    const silent = macroRecall({
      labels: ["a", "b", "a", "b"],
      predictions: [null, null, null, null],
    })
    expect(silent.recall).toBe(0)
    expect(silent.recallExcludingAbstentions).toBe(0)
    expect(silent.coverage).toBe(0)
  })
})

describe("insufficient data is a verdict, not a failure", () => {
  const enough = grid(10, 4, 4)

  test("fewer than 30 items for one label is insufficient_data", () => {
    const thin = grid(10, 2, 2)
    const result = insufficientData({
      table: { labels: thin.labels, predictions: thin.labels.map(() => "a") },
      groups: thin.groups,
      interval: { lower: 0.01, upper: 0.09 },
    })
    expect(result.insufficient).toBe(true)
    expect(result.verdict).toBe("insufficient_data")
    expect(result.minSupport).toBe(20)
    expect(result.reasons.some((reason) => reason.includes("20 test items"))).toBe(true)
  })

  test("fewer than five groups is insufficient_data", () => {
    const result = insufficientData({
      table: { labels: enough.labels, predictions: enough.labels.map(() => "a") },
      groups: enough.groups.map((_, index) => "g" + String(index % 4)),
      interval: { lower: 0.01, upper: 0.09 },
    })
    expect(result.insufficient).toBe(true)
    expect(result.groups).toBe(4)
    expect(result.reasons.some((reason) => reason.includes("4 groups"))).toBe(true)
  })

  test("a CI too wide to resolve five points is insufficient_data", () => {
    const result = insufficientData({
      table: { labels: enough.labels, predictions: enough.labels.map(() => "a") },
      groups: enough.groups,
      interval: { lower: -0.4, upper: 0.4 },
    })
    expect(result.insufficient).toBe(true)
    expect(result.width).toBeCloseTo(0.8)
  })

  test("an ample table with a narrow interval is sufficient", () => {
    const result = insufficientData({
      table: { labels: enough.labels, predictions: enough.labels.map(() => "a") },
      groups: enough.groups,
      interval: { lower: 0.01, upper: 0.09 },
    })
    expect(result.insufficient).toBe(false)
    expect(result.verdict).toBe("sufficient")
    expect(result.minSupport).toBe(40)
    expect(result.groups).toBe(10)
  })
})

describe("the paired bootstrap", () => {
  const fixture = grid(10, 4, 4)
  const head = {
    labels: fixture.labels,
    predictions: fixture.labels.map((label) => label),
  }
  const baseline = {
    labels: fixture.labels,
    predictions: fixture.labels.map(() => "b"),
  }

  test("is deterministic for a fixed seed and resamples groups, not items", () => {
    const first = pairedBootstrap({
      head,
      baseline,
      groups: fixture.groups,
      resamples: 10000,
      seed: 7,
    })
    const replay = pairedBootstrap({
      head,
      baseline,
      groups: fixture.groups,
      resamples: 10000,
      seed: 7,
    })
    expect(replay).toEqual(first)
    expect(first.groups).toBe(10)
    expect(first.resamples).toBe(10000)
    expect(first.metric).toBe("macro recall")
  })

  test("reports the interval of the difference, and pairing is what makes it zero", () => {
    const report = pairedBootstrap({
      head,
      baseline,
      groups: fixture.groups,
      resamples: 2000,
      seed: 1,
    })
    expect(report.difference).toBeCloseTo(0.5)
    expect(report.lower).toBeLessThanOrEqual(report.difference)
    expect(report.upper).toBeGreaterThanOrEqual(report.difference)

    // The same answers in both arms have a difference of exactly zero on every
    // resample. An unpaired bootstrap would still report a nonzero interval.
    const identical = pairedBootstrap({
      head,
      baseline: head,
      groups: fixture.groups,
      resamples: 500,
      seed: 3,
    })
    expect(identical.difference).toBe(0)
    expect(identical.lower).toBe(0)
    expect(identical.upper).toBe(0)
  })
})

describe("the promotion rule reads the interval, not just the point", () => {
  test("a 5+ point winner whose interval excludes zero is promoted", () => {
    const fixture = grid(10, 4, 4)
    let bSeen = 0
    const predictions = fixture.labels.map((label) => {
      if (label === "a") return "a"
      bSeen += 1
      return bSeen <= 2 ? "a" : "b"
    })
    const result = runFixture(verificationOf(fixture, predictions))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("promote: promote")
    expect(result.stdout).toContain("macro recall 0.97 vs prior 0.50")
  })

  test("a 5-point winner whose interval crosses zero is refused", () => {
    const fixture = grid(20, 2, 2)
    let aSeen = 0
    const predictions = fixture.labels.map((label) => {
      if (label === "b") return "b"
      aSeen += 1
      return aSeen <= 4 ? "a" : "b"
    })
    const result = runFixture(verificationOf(fixture, predictions))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("promote: refused")
    expect(result.stdout).toContain("interval-includes-zero")
    expect(result.stdout).toContain("macro recall 0.55 vs prior 0.50")
  })

  test("a 6-point winner with a lower bound under 5 points is provisional", () => {
    const fixture = grid(50, 1, 1)
    let aSeen = 0
    const predictions = fixture.labels.map((label) => {
      if (label === "b") return "b"
      aSeen += 1
      return aSeen <= 6 ? "a" : "b"
    })
    const result = runFixture(verificationOf(fixture, predictions))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("promote: provisional")
    expect(result.stdout).toContain("macro recall 0.56 vs prior 0.50")
  })

  test("a thin verification is insufficient_data, never a refusal", () => {
    const fixture = grid(4, 5, 5)
    const predictions = fixture.labels.map((label) => label)
    const result = runFixture(verificationOf(fixture, predictions))
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("promote: insufficient_data")
    expect(result.stdout).not.toContain("promote: refused")
  })
})

describe("BSS imputes abstentions at the training base rate", () => {
  test("a fully abstaining model scores zero skill", () => {
    const report = brierSkill({
      predictions: [null, null, null, null],
      labels: [1, 0, 1, 0],
      pbarFrom: [1, 0],
    })
    expect(report.pbar).toBeCloseTo(0.5)
    expect(report.coverage).toBe(0)
    expect(report.answered).toBe(0)
    expect(report.bss).toBe(0)
  })

  test("pbar comes from the training groups, not the test labels", () => {
    const report = brierSkill({
      predictions: [0.9, 0.1, 0.8, 0.2],
      labels: [1, 0, 1, 0],
      pbarFrom: [0, 0, 0, 1],
    })
    // The test labels average 0.50; the training groups average 0.25. If the
    // implementation recomputed pbar from the rows it scored, this would be 0.50.
    expect(report.pbar).toBeCloseTo(0.25)
    expect(report.pbar).not.toBeCloseTo(0.5)
    expect(report.coverage).toBe(1)
    expect(report.bss).toBeGreaterThan(0)
  })
})
