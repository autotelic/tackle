import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { describe, expect, test } from "vitest"
import { loadCorpus } from "./evaluate.ts"
import { featureSchemaHash } from "./features.ts"
import {
  DIVERSITY_FLOOR,
  SEPARABILITY_LIMIT,
  diversity,
  diversityGate,
  forbidden,
  leaks,
  purity,
  recoverability,
  separability,
  type Table,
} from "./leak.ts"
import { matrixOf, separabilityOf, tableOf } from "./matrix.ts"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const corpusPath = fileURLToPath(
  new URL("../../joggle/testdata/single-path-corpus.jsonl", import.meta.url),
)
const corpus = loadCorpus(readFileSync(corpusPath, "utf8"))
const manifestPath = fileURLToPath(
  new URL("../../joggle/testdata/single-path-corpus.jsonl.manifest.json", import.meta.url),
)

/** A hand-built table, so a leak can be planted and the audit watched. */
const fixture = (
  featureNames: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<number>>,
  labels: ReadonlyArray<string>,
): Table => ({ featureNames, rows, labels })

const alternating = (count: number): ReadonlyArray<string> =>
  Array.from({ length: count }, (_, index) => (index % 2 === 0 ? "b" : "a"))

describe("purity has teeth", () => {
  test("a feature equal to the label is a leak", () => {
    const labels = alternating(8)
    const rows = labels.map((label) => [label === "a" ? 1 : 0])
    const table = fixture(["planted"], rows, labels)

    const [row] = purity(table)
    expect(row?.purity).toBe(1)
    expect(row?.values).toBe(2)
    expect(row?.leak).toBe(true)
    expect(leaks(table)).toHaveLength(1)
  })

  test("a constant feature is not a leak", () => {
    const table = fixture(
      ["constant"],
      alternating(8).map(() => [1]),
      alternating(8),
    )
    expect(purity(table)[0]?.leak).toBe(false)
    expect(leaks(table)).toEqual([])
  })

  test("a perfect split of one item per class is a coincidence, not a leak", () => {
    const table = fixture(["planted"], [[1], [0]], ["a", "b"])
    expect(purity(table)[0]?.purity).toBe(1)
    expect(purity(table)[0]?.values).toBe(2)
    // The rule needs two items per class before a perfect split is a channel.
    expect(leaks(table)).toEqual([])
  })
})

describe("recoverability has teeth", () => {
  test("a feature that orders the label is recovered by one threshold", () => {
    const labels = ["a", "a", "a", "b", "b", "b"]
    const table = fixture(
      ["ordered"],
      labels.map((_, index) => [index]),
      labels,
    )

    const stump = recoverability(table)
    expect(stump.feature).toBe("ordered")
    expect(stump.accuracy).toBe(1)
    expect(stump.balanced).toBe(1)
    expect(stump.correct).toBe(6)
  })

  test("a feature with no signal is no better than the constant predictor", () => {
    const labels = alternating(10)
    const table = fixture(
      ["noise"],
      labels.map(() => [0]),
      labels,
    )
    const stump = recoverability(table)
    expect(stump.accuracy).toBe(0.5)
    expect(stump.feature).toBeNull()
  })
})

describe("separability has teeth", () => {
  test("a corpus where the label is a function of one feature is caught", () => {
    // The planted column orders the label perfectly and the groups hold both
    // labels, so this is a leak a head would learn and the gate must refuse.
    const labels = Array.from({ length: 20 }, (_, index) => (index < 10 ? "a" : "b"))
    const rows = labels.map((_, index) => [index])
    // Ten groups of two, so every fold has a training set that still contains
    // both labels and a held-out group that repeats the split.
    const groups = labels.map((_, index) => "g" + String(Math.floor(index / 2)))
    const table = fixture(["planted"], rows, labels)

    const report = separability(table, groups)
    expect(report.folds).toBe(10)
    expect(report.groups).toBe(10)
    expect(report.gate).toBe("fail")
    expect(report.top[0]?.feature).toBe("planted")
    expect(report.top[0]?.balanced).toBeGreaterThanOrEqual(0.9)
    expect(report.features.some((row) => row.balanced > SEPARABILITY_LIMIT)).toBe(true)
  })

  test("a feature that cannot split is at chance, and the gate passes", () => {
    const labels = alternating(20)
    const table = fixture(
      ["constant"],
      labels.map(() => [1]),
      labels,
    )
    // Groups pair one item of each label, so holding a group out still leaves a
    // balanced training set and a constant predictor at exactly chance.
    const groups = labels.map((_, index) => "g" + String(Math.floor(index / 2)))
    const report = separability(table, groups)
    expect(report.gate).toBe("pass")
    expect(report.top[0]?.balanced).toBe(0.5)
  })
})

describe("diversity has teeth", () => {
  test("a table whose features are all constant fails the gate", () => {
    const labels = alternating(8)
    const table = fixture(
      ["atoms.count", "site.numbers", "helper.calls"],
      labels.map(() => [1, 0, 2]),
      labels,
    )
    const rows = diversity(table)
    expect(rows.map((row) => row.values)).toEqual([1, 1, 1])
    expect(rows.every((row) => row.constant)).toBe(true)
    expect(diversityGate(rows).gate).toBe("fail")
  })

  test("a path family that is constant does not veto a table that varies overall", () => {
    const labels = alternating(8)
    const table = fixture(
      [
        "atoms.count",
        "atoms.refs",
        "site.a",
        "site.b",
        "site.c",
        "site.d",
        "site.e",
        "helper.a",
        "helper.b",
        "helper.c",
      ],
      labels.map((_, index) => [
        index % 2,
        index % 3,
        index % 2,
        index % 3,
        index % 4,
        index % 5,
        index % 2,
        1,
        2,
        3,
      ]),
      labels,
    )
    const report = diversityGate(diversity(table))
    expect(report.varying).toBe(7)
    expect(report.share).toBe(0.7)
    // `helper` is constant, but it is one leaf key in a path-derived vocabulary;
    // requiring every key name to vary would refuse a corpus for its schema.
    expect(report.gate).toBe("pass")
  })

  test("a corpus with a varying feature in every family passes", () => {
    const labels = alternating(8)
    const table = fixture(
      ["atoms.count", "site.numbers", "helper.calls"],
      labels.map((_, index) => [index % 3, index % 2, index % 4]),
      labels,
    )
    expect(diversityGate(diversity(table)).gate).toBe("pass")
  })
})

describe("the committed corpus", () => {
  const table = tableOf(corpus.items)
  const report = matrixOf({ items: corpus.items, corpusHash: corpus.corpusHash })

  test("is the corpus the baseline was built from", () => {
    expect(report.corpusHash).toBe("3a04271c51e9fba0")
    expect(report.shape).toEqual([120, table.featureNames.length])
    expect(report.balance.support).toBe(120)
    expect(report.balance.labels.map((row) => row.support)).toEqual([80, 40])
    expect(report.featureSchemaHash).toBe(featureSchemaHash(table.featureNames))
  })

  test("has no leak, no forbidden name, and no non-finite value", () => {
    expect(report.nan).toBe(0)
    expect(report.leaks).toBe(0)
    expect(report.forbidden).toEqual([])
    expect(report.purity.filter((row) => row.leak)).toEqual([])
    // The audit really did look at every column.
    expect(report.purity).toHaveLength(table.featureNames.length)
  })

  test("a stump does not reach the prior by five points", () => {
    // The prior is the constant-majority number for the ledger's shape, not the
    // balanced 0.50 the corpus would flatter a reader with.
    expect(report.baseline.priorWeightedAccuracy).toBeCloseTo(0.85)
    expect(report.baseline.balancedAccuracy).toBeCloseTo(0.5)
    expect(report.stump.accuracy).toBeLessThanOrEqual(report.baseline.priorWeightedAccuracy + 0.05)
    expect(report.purity.every((row) => row.purity < 1)).toBe(true)
  })

  test("passes the diversity gate, and the separability gate is not a pass by default", () => {
    // The corpus this pass replaced had 30 of 62 constant columns: separability
    // passed because nothing could split, not because the label was independent of
    // shape. Both numbers are asserted together so either failure alone is visible.
    expect(report.diversity.varying).toBeGreaterThanOrEqual(
      Math.ceil(table.featureNames.length * DIVERSITY_FLOOR),
    )
    expect(report.diversity.constant).toBeLessThanOrEqual(
      table.featureNames.length - Math.ceil(table.featureNames.length * DIVERSITY_FLOOR),
    )
    expect(report.diversity.share).toBeGreaterThanOrEqual(DIVERSITY_FLOOR)
    expect(report.diversity.gate).toBe("pass")

    const separabilityReport = separabilityOf(corpus.items)
    expect(separabilityReport.folds).toBe(10)
    expect(separabilityReport.groups).toBeGreaterThanOrEqual(10)
    expect(separabilityReport.gate).toBe("pass")
    expect(separabilityReport.top).toHaveLength(5)
    expect(separabilityReport.features.every((row) => row.balanced <= SEPARABILITY_LIMIT)).toBe(
      true,
    )

    // The matrix artifact owns the reports now; the generator's manifest keeps only
    // hash, seed, versions, counts and groups.
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    expect(manifest["separability"]).toBeUndefined()
  })

  test("forbidden names the token it found", () => {
    const table = fixture(["site.reimplements.count"], [[1]], ["reimplements"])
    expect(forbidden(table)).toEqual([
      { feature: "site.reimplements.count", token: "reimplements" },
    ])
  })
})

describe("standin matrix", () => {
  test("writes the artifact and prints one line", () => {
    const dir = mkdtempSync(join(tmpdir(), "standin-matrix-"))
    const out = join(dir, "matrix.json")
    const cli = join(packageRoot, "src", "cli.ts")
    const result = spawnSync(
      process.execPath,
      ["--conditions=development", cli, "matrix", "--corpus", corpusPath, "--out", out],
      { encoding: "utf8", cwd: packageRoot },
    )

    expect(result.status).toBe(0)
    expect(result.stdout).toContain("rows 120")
    expect(result.stdout).toContain("cols " + String(tableOf(corpus.items).featureNames.length))
    expect(result.stdout).toContain("stump ")
    expect(result.stdout).toContain("prior 0.85")
    expect(result.stdout).toContain("leaks: 0")

    const written = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>
    expect(written["corpusHash"]).toBe("3a04271c51e9fba0")
    expect(written["featureSchemaHash"]).toBe(featureSchemaHash(tableOf(corpus.items).featureNames))
    expect(written["shape"]).toEqual([120, tableOf(corpus.items).featureNames.length])
    expect(written["nan"]).toBe(0)
    expect(written["leaks"]).toBe(0)
    expect(Array.isArray(written["purity"])).toBe(true)
    expect(written["stump"]).toHaveProperty("accuracy")
    expect(written["stump"]).toHaveProperty("balanced")
    expect(written["prior"]).toHaveProperty("weights")
    const diversity = written["diversity"] as Record<string, unknown>
    const columns = tableOf(corpus.items).featureNames.length
    expect(diversity["gate"]).toBe("pass")
    expect(diversity["varying"]).toBeGreaterThanOrEqual(Math.ceil(columns * DIVERSITY_FLOOR))
    expect(Number(diversity["constant"]) + Number(diversity["varying"])).toBe(columns)
    expect(typeof diversity["share"]).toBe("number")
    const separability = written["separability"] as Record<string, unknown>
    expect(separability["gate"]).toBe("pass")
    expect(Array.isArray(separability["top"])).toBe(true)
  })

  test("refuses a corpus whose feature columns are all constant", () => {
    const dir = mkdtempSync(join(tmpdir(), "standin-constant-"))
    const corpusPath = join(dir, "constant.jsonl")
    const out = join(dir, "matrix.json")
    // Same shape, different label: only the answer moves, so every structural
    // column is constant and the gate must refuse the reading.
    writeFileSync(
      corpusPath,
      [
        JSON.stringify({ state: { panel: { fields: ["a"] } }, label: "x" }),
        JSON.stringify({ state: { panel: { fields: ["a"] } }, label: "y" }),
      ].join("\n") + "\n",
    )
    const cli = join(packageRoot, "src", "cli.ts")
    const result = spawnSync(
      process.execPath,
      ["--conditions=development", cli, "matrix", "--corpus", corpusPath, "--out", out],
      { encoding: "utf8", cwd: packageRoot },
    )

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("diversity gate failed")
    // The refusal has a receipt: the artifact is written before the command fails.
    expect(existsSync(out)).toBe(true)
  })
})
