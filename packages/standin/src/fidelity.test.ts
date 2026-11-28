import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"
import { describe, expect, test } from "vitest"
import { classifyFidelity, noulFidelity, type GroupIndex, type LabelAnswers } from "./fidelity.ts"

/*
 * Gate A, and the receipt that says which gate cleared.
 *
 * The fixtures are plans, not corpora: each label says how many items the teacher
 * put there, how many the head answered correctly, and how many it answered wrongly.
 * A plan with `correct: 0` and every item answered wrongly is exactly the constant
 * head, which is the case that matters -- the gate must not be purchasable with the
 * prior.
 *
 * The numbers are chosen so the printed bars land where the pre-registration puts
 * them: a passing fixture at 0.91 / 0.71 / 0.70, and one that is right about almost
 * everything it answers while answering half of it.
 */

const promote = fileURLToPath(new URL("../scripts/promote.mjs", import.meta.url))

interface LabelPlan {
  readonly label: string
  readonly support: number
  /** How many of this label's items the head answers correctly. */
  readonly correct: number
  /** How many it answers with `wrongLabel` instead: answered, but wrong. */
  readonly wrong?: number
  readonly wrongLabel?: string
}

interface Fixture {
  readonly head: LabelAnswers
  readonly teacher: Readonly<Record<string, string>>
  readonly groups: GroupIndex
  readonly decisions: ReadonlyArray<{
    readonly hash: string
    readonly teacher: string
    readonly predicted: string | null
    readonly group: string
  }>
}

/** A plan per label; the first plan's label is the one a wrong answer falls back to. */
const fixture = (plans: ReadonlyArray<LabelPlan>, repoCount = 6): Fixture => {
  const majority = plans[0]?.label ?? ""
  let index = 0
  const head: Record<string, string | null> = {}
  const teacher: Record<string, string> = {}
  const groups: Record<string, string> = {}
  plans.forEach((plan, planIndex) => {
    for (let at = 0; at < plan.support; at += 1) {
      const id = "item/" + String(index)
      // Round-robin over repositories, offset per label so no two labels share a
      // repository shape. A support of 30 over 6 repositories is 5 per repository.
      groups[id] = "repo/" + String((at + planIndex) % repoCount)
      teacher[id] = plan.label
      index += 1
      if (at < plan.correct) head[id] = plan.label
      else if (at < plan.correct + (plan.wrong ?? 0)) head[id] = plan.wrongLabel ?? majority
      else head[id] = null
    }
  })
  return {
    head,
    teacher,
    groups,
    decisions: Object.keys(teacher).map((id) => ({
      hash: id,
      teacher: teacher[id] ?? "",
      predicted: head[id] ?? null,
      group: groups[id] ?? "",
    })),
  }
}

/** `count` minority labels, each answered perfectly at `support` items. */
const smalls = (count: number, support = 30): ReadonlyArray<LabelPlan> =>
  Array.from({ length: count }, (_, at) => ({
    label: "minority-" + String(at),
    support,
    correct: support,
  }))

/**
 * Right at all three bars: macro 0.91, minority 0.71, coverage 0.70.
 *
 * The majority is answered on 135 of 200 items, the mid minority on 48 of 190, and
 * ten small minority labels perfectly. Coverage is exactly 0.70 -- the bar, not above
 * it -- which is the boundary a pass has to survive.
 */
const passingPlans = (): ReadonlyArray<LabelPlan> => [
  { label: "majority", support: 200, correct: 133, wrong: 2 },
  { label: "minority-mid", support: 190, correct: 48 },
  ...smalls(10),
]

const passing = () => fixture(passingPlans())

/**
 * The prior wearing a head: always the teacher's majority, never anything else.
 *
 * Agreement is 0.90 and macro recall is 0.33, and both are "high" next to a constant
 * head's actual failing number -- minority recall, which is exactly zero.
 */
const constantHead = () =>
  fixture([
    { label: "majority", support: 540, correct: 540 },
    { label: "minority-a", support: 30, correct: 0, wrong: 30 },
    { label: "minority-b", support: 30, correct: 0, wrong: 30 },
  ])

/** 0.95 macro recall, but every answer is on the ten small labels: coverage 0.50. */
const highMacroLowCoverage = () =>
  fixture([{ label: "majority", support: 3000, correct: 1350 }, ...smalls(10)])

/**
 * Macro clears the bar, coverage clears the bar at exactly 0.70, and the minority is
 * the only thing that fails: the majority is answered perfectly, a large minority
 * label with 0.10 recall drags the pooled minority number down.
 */
const minorityShort = () =>
  fixture([
    { label: "majority", support: 1100, correct: 1100 },
    ...smalls(9),
    { label: "minority-big", support: 1000, correct: 100, wrong: 189 },
  ])

const tmpdirOf = () => mkdtempSync(join(tmpdir(), "standin-fidelity-"))

const verificationOf = (sides: Fixture, corpusHash = "f1xture000000000") => ({
  kind: "standin/evaluate",
  corpusHash,
  prior: { majority: 0.5, majorityLabel: "majority", source: "fixture", weights: {} },
  decisions: sides.decisions,
})

const runPromote = (verification: unknown) => {
  const dir = tmpdirOf()
  const verificationPath = join(dir, "verification.json")
  const receiptPath = join(dir, "receipt.json")
  writeFileSync(verificationPath, JSON.stringify(verification))
  const result = spawnSync(
    process.execPath,
    [promote, "--gate", "A", "--verification", verificationPath, "--receipt", receiptPath],
    { encoding: "utf8" },
  )
  return { result, receiptPath }
}

describe("Gate A for a label head", () => {
  test("a constant head has high agreement, zero minority recall, and is refused", () => {
    const sides = constantHead()
    const report = classifyFidelity(sides)

    expect(report.agreement).toBeCloseTo(0.9)
    expect(report.coverage).toBe(1)
    expect(report.minorityRecall).toBe(0)
    // The majority label is 100% recall; the two minority labels are 0%; 1/3 macro.
    expect(report.macroRecallVsTeacher).toBeCloseTo(1 / 3, 2)
    expect(report.verdict).toBe("refuse")
    expect(report.failures.some((failure) => failure.startsWith("minority recall 0.00 <"))).toBe(
      true,
    )

    // The prior row is printed beside the head, measured by the same functions. For a
    // constant head the two rows are the same numbers -- which is the point.
    expect(report.priorRow.macroRecallVsTeacher).toBeCloseTo(report.macroRecallVsTeacher)
    expect(report.priorRow.minorityRecall).toBe(0)
    expect(report.priorRow.agreement).toBeCloseTo(0.9)
  })

  test("high macro recall does not rescue coverage below the floor", () => {
    const report = classifyFidelity(highMacroLowCoverage())

    expect(report.macroRecallVsTeacher).toBeCloseTo(0.95, 2)
    expect(report.minorityRecall).toBe(1)
    expect(report.coverage).toBe(0.5)
    expect(report.verdict).toBe("refuse")
    expect(report.reason).toBe("coverage 0.50 < 0.70")
  })

  test("a head at 0.91 / 0.71 / 0.70 clears the gate", () => {
    const report = classifyFidelity(passing())

    expect(report.macroRecallVsTeacher).toBeCloseTo(0.91, 2)
    expect(report.minorityRecall).toBeCloseTo(0.71, 2)
    expect(report.coverage).toBe(0.7)
    expect(report.failures).toEqual([])
    expect(report.verdict).toBe("pass")
    expect(report.reason).toBeNull()
    // The prior printed beside it is not the head's row: 12 labels, one majority.
    expect(report.priorRow.macroRecallVsTeacher).toBeCloseTo(1 / 12)
    expect(report.priorRow.minorityRecall).toBe(0)
  })

  test("a head that answers one repository and not another is refused, not scored", () => {
    const sides = passing()
    const head: Record<string, string | null> = {}
    for (const [id, label] of Object.entries(sides.head)) {
      if (sides.groups[id] !== "repo/0") head[id] = label ?? null
    }
    expect(() => classifyFidelity({ head, teacher: sides.teacher, groups: sides.groups })).toThrow(
      /group\(s\) repo\/0 appear in the teacher and not the head/,
    )
  })
})

describe("thin samples are insufficient_data, never a refusal", () => {
  test("four repositories", () => {
    const report = classifyFidelity(fixture(passingPlans(), 4))
    expect(report.verdict).toBe("insufficient_data")
    expect(report.sufficiency.repos).toBe(4)
    expect(report.failures.some((failure) => failure.includes("4 repositories (< 5)"))).toBe(true)
  })

  test("29 pooled items on a label", () => {
    const report = classifyFidelity(
      fixture(
        [
          { label: "majority", support: 70, correct: 70 },
          { label: "minority", support: 35, correct: 35 },
          { label: "thin", support: 29, correct: 29 },
        ],
        5,
      ),
    )
    expect(report.verdict).toBe("insufficient_data")
    expect(report.failures).toContain("label thin has 29 pooled items (< 30)")
  })

  test("a repository with only four items of a label", () => {
    const report = classifyFidelity(
      fixture(
        [
          { label: "majority", support: 70, correct: 70 },
          { label: "minority", support: 35, correct: 35 },
          { label: "thin", support: 30, correct: 30 },
        ],
        7,
      ),
    )
    expect(report.verdict).toBe("insufficient_data")
    expect(
      report.failures.some((failure) => /^label thin has 4 items in repo\//.test(failure)),
    ).toBe(true)
    // The label is sufficient pooled; only its distribution is thin.
    expect(report.sufficiency.minPooled).toBe(30)
    expect(report.sufficiency.minPerRepo).toBe(4)
  })

  test("a repository that is missing a label", () => {
    const sides = fixture(
      [
        { label: "majority", support: 70, correct: 70 },
        { label: "minority", support: 35, correct: 35 },
        { label: "thin", support: 30, correct: 30 },
      ],
      6,
    )
    // Move one repository's five `thin` items into another, so every label is
    // plentifully pooled and one repository simply has none of one label.
    const groups: Record<string, string> = { ...sides.groups }
    for (const [id, label] of Object.entries(sides.teacher)) {
      if (label === "thin" && groups[id] === "repo/5") groups[id] = "repo/4"
    }
    const report = classifyFidelity({ head: sides.head, teacher: sides.teacher, groups })
    expect(report.verdict).toBe("insufficient_data")
    expect(report.failures).toContain("repo repo/5 has no label thin")
  })
})

interface NoulRow {
  readonly teacher: number
  readonly head: number | null
  readonly count: number
}

/** A Noul fixture, with round-robin repositories so the split is grouped. */
const noulFixture = (blocks: ReadonlyArray<NoulRow>, repoCount = 6) => {
  const teacher: Record<string, number> = {}
  const head: Record<string, number | null> = {}
  const groups: Record<string, string> = {}
  let index = 0
  for (const block of blocks) {
    for (let at = 0; at < block.count; at += 1) {
      const id = "item/" + String(index)
      teacher[id] = block.teacher
      head[id] = block.head
      groups[id] = "repo/" + String(index % repoCount)
      index += 1
    }
  }
  return { head, teacher, groups }
}

describe("Gate A for a Noul head", () => {
  test("0.92 sign agreement with MAD 0.20 is refused on the difference", () => {
    const report = noulFidelity({
      ...noulFixture([
        { teacher: 1, head: 0, count: 4 },
        { teacher: 1, head: 1, count: 46 },
        { teacher: 0, head: 1, count: 4 },
        { teacher: 0, head: 0.3, count: 40 },
        { teacher: 0, head: 0, count: 6 },
      ]),
      threshold: 0.5,
    })

    expect(report.signAgreement).toBeCloseTo(0.92)
    expect(report.meanAbsoluteDifference).toBeCloseTo(0.2)
    expect(report.coverage).toBe(1)
    expect(report.verdict).toBe("refuse")
    expect(report.reason).toBe("mean absolute difference 0.20 > 0.15")
  })

  test("0.91 sign agreement with MAD 0.14 clears the gate", () => {
    const report = noulFidelity({
      ...noulFixture([
        { teacher: 1, head: 0, count: 5 },
        { teacher: 1, head: 1, count: 45 },
        { teacher: 0, head: 1, count: 4 },
        { teacher: 0, head: 0.2, count: 25 },
        { teacher: 0, head: 0, count: 21 },
      ]),
      threshold: 0.5,
    })

    expect(report.signAgreement).toBeCloseTo(0.91)
    expect(report.meanAbsoluteDifference).toBeCloseTo(0.14)
    expect(report.verdict).toBe("pass")
  })

  test("a fully abstaining head is scored at the base rate and fails coverage", () => {
    const report = noulFidelity({
      ...noulFixture([
        { teacher: 1, head: null, count: 50 },
        { teacher: 0, head: null, count: 50 },
      ]),
      threshold: 0.5,
    })

    expect(report.coverage).toBe(0)
    // Scored at the teacher's base rate, not at zero and not at the threshold.
    expect(report.baseRate).toBeCloseTo(0.5)
    expect(report.signAgreement).toBeCloseTo(0.5)
    expect(report.meanAbsoluteDifference).toBeCloseTo(0.5)
    expect(report.verdict).toBe("refuse")
    expect(report.failures).toContain("coverage 0.00 < 0.70")
  })
})

describe("the receipt and the gate name", () => {
  test("a fidelity pass prints one line and writes clearedGate and the numbers", () => {
    const { result, receiptPath } = runPromote(verificationOf(passing()))

    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(
      "promote(A-fidelity): pass -- macro 0.91, minority 0.71, coverage 0.70",
    )
    expect(result.stdout.trim().split("\n")).toHaveLength(1)

    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
    expect(receipt.clearedGate).toBe("A-fidelity")
    expect(receipt.gate).toBe("A")
    expect(receipt.mode).toBe("fidelity")
    expect(receipt.verdict).toBe("pass")
    expect(receipt.numbers.macroRecallVsTeacher).toBeCloseTo(0.91, 2)
    expect(receipt.numbers.minorityRecall).toBeCloseTo(0.71, 2)
    expect(receipt.numbers.coverage).toBe(0.7)
    expect(receipt.numbers.priorRow.minorityRecall).toBe(0)
  })

  test("a fidelity refusal exits non-zero, names the failing number, and clears no gate", () => {
    const { result, receiptPath } = runPromote(verificationOf(minorityShort()))

    expect(result.status).not.toBe(0)
    expect(result.stdout.trim()).toBe("promote(A-fidelity): refused -- minority recall 0.29 < 0.70")
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
    expect(receipt.clearedGate).toBe("none")
    expect(receipt.verdict).toBe("refused")
    expect(receipt.reason).toBe("minority recall 0.29 < 0.70")
    expect(receipt.numbers.minorityRecall).toBeCloseTo(0.2913, 3)
  })

  test("a decision without a teacher label is refused by its index", () => {
    const sides = passing()
    const decisions = sides.decisions.map((decision, index) =>
      index === 4
        ? { hash: decision.hash, predicted: decision.predicted, group: decision.group }
        : decision,
    )
    const { result } = runPromote({ ...verificationOf(sides), decisions })

    expect(result.status).not.toBe(0)
    expect(result.stdout.trim()).toBe(
      "promote(A-fidelity): refused -- decision 4 has no teacher label (reason: verification-unreadable)",
    )
  })

  test("Gate B refuses by name, because its label source does not exist", () => {
    const dir = tmpdirOf()
    const receiptPath = join(dir, "receipt.json")
    const result = spawnSync(process.execPath, [promote, "--gate", "B", "--receipt", receiptPath], {
      encoding: "utf8",
    })

    expect(result.status).not.toBe(0)
    expect(result.stdout.trim()).toBe(
      "promote(B-correctness): refused -- no human or execution labels present",
    )
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
    expect(receipt.gate).toBe("B")
    expect(receipt.clearedGate).toBe("none")
    expect(receipt.reason).toBe("no human or execution labels present")
  })

  test("a verification without a teacher keeps the margin block, and clears no gate", () => {
    const sides = passing()
    const { result, receiptPath } = runPromote({
      ...verificationOf(sides),
      decisions: sides.decisions.map(({ hash, predicted, group }) => ({
        hash,
        label: sides.teacher[hash] ?? "",
        predicted,
        group,
      })),
    })

    // The margin block's word is unchanged, but its receipt says which gate cleared:
    // none. A margin over the prior is a different claim from fidelity.
    expect(result.stdout.trim().startsWith("promote: ")).toBe(true)
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"))
    expect(receipt.clearedGate).toBe("none")
    expect(receipt.mode).toBe("margin")
  })
})
