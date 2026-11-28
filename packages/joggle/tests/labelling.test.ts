import { expect, it } from "@effect/vitest"
import type { NaturalCandidate } from "../src/census.ts"
import { splitOf } from "../src/census.ts"
import {
  distributionOf,
  labelledJsonl,
  labelledLineOf,
  LabelOutcome,
  type LabelledLine,
} from "../src/labelling.ts"
import { expandQuestion } from "../src/rules/reversal.ts"

const candidateOf = (overrides: Partial<NaturalCandidate> = {}): NaturalCandidate => ({
  candidateId: "c1",
  ruleId: "joggle/reversal",
  repo: "/fixtures/one",
  org: "fixture",
  commit: "commit-one",
  group: "one",
  className: "groups",
  state: {
    stage: "expand",
    earlier: [],
    panel: {
      fields: ["id", "name"],
      occurrences: 3,
      declarations: ["A", "B", "C"],
      fieldTypes: [],
    },
  },
  ...overrides,
})

const lineOf = (input: {
  readonly id: string
  readonly repo: string
  readonly label: string | null
}): LabelledLine =>
  labelledLineOf({
    candidate: candidateOf({
      candidateId: input.id,
      group: input.repo,
      repo: "/fixtures/" + input.repo,
    }),
    question: expandQuestion,
    outcome:
      input.label === null
        ? LabelOutcome.Miss({ reason: "the teacher was not reached" })
        : LabelOutcome.Answer({
            answer: { label: input.label, probabilities: { [input.label]: 1 } },
          }),
  })

it("a miss is null with a reason, never a fabricated label", () => {
  const line = labelledLineOf({
    candidate: candidateOf(),
    question: expandQuestion,
    outcome: LabelOutcome.Miss({ reason: "no-head" }),
  })
  expect(line.label).toBeNull()
  expect(line.probabilities).toBeNull()
  expect(line.reason).toBe("no-head")
  expect(line.teacher.answerSetHash).toBe("")
  expect(line.question).toEqual(expandQuestion)
  expect(JSON.parse(labelledJsonl([line]))).toEqual(line)
})

it("an answer records the label, distribution and question hash", () => {
  const line = labelledLineOf({
    candidate: candidateOf(),
    question: expandQuestion,
    outcome: LabelOutcome.Answer({
      answer: { label: "one_thing", probabilities: { one_thing: 0.9, unrelated: 0.1 } },
    }),
  })
  expect(line.label).toBe("one_thing")
  expect(line.probabilities).toEqual({ one_thing: 0.9, unrelated: 0.1 })
  expect(line.teacher.answerSetHash).not.toBe("")
  expect(line.reason).toBeUndefined()
})

it("the class split is derived from the stage map and each candidate's facts", () => {
  const split = splitOf([
    { className: "exact", state: { panel: { declarations: [] } } },
    {
      className: "contained",
      state: { panel: { wholeFields: [], partFields: [] } },
    },
    {
      className: "groups",
      state: { panel: { fields: [], occurrences: 1, declarations: [] } },
    },
    // A class the rule does not name, and a judgement candidate missing the
    // facts its stage requires: both are unreachable, not yield.
    { className: "sites", state: {} },
    { className: "groups", state: { panel: { fields: [] } } },
  ])
  expect(split.decidable).toBe(2)
  expect(split.judgement).toBe(1)
  expect(split.unreachable).toBe(2)
  expect(split.supportedFor).toEqual({
    decidable: "fact",
    judgement: "expand",
    unreachable: null,
  })
})

it("per-repo and pooled counts sum to the labelled row count", () => {
  const lines = [
    lineOf({ id: "a1", repo: "one", label: "one_thing" }),
    lineOf({ id: "a2", repo: "one", label: "unrelated" }),
    lineOf({ id: "b1", repo: "two", label: "one_thing" }),
    lineOf({ id: "b2", repo: "two", label: null }),
  ]
  const distribution = distributionOf({
    lines,
    labelSet: expandQuestion.labelSet,
    question: expandQuestion,
  })

  expect(distribution.pooled.rows).toBe(lines.length)
  expect(distribution.pooled.labelled).toBe(3)
  expect(distribution.pooled.misses).toBe(1)
  expect(
    Object.values(distribution.pooled.labels).reduce((sum, count) => sum + count, 0),
  ).toBe(distribution.pooled.labelled)
  expect(
    distribution.repos.reduce((sum, repo) => sum + repo.labelled, 0),
  ).toBe(distribution.pooled.labelled)
  expect(distribution.repos.reduce((sum, repo) => sum + repo.misses, 0)).toBe(
    distribution.pooled.misses,
  )
  for (const repo of distribution.repos) {
    expect(repo.rows).toBe(repo.labelled + repo.misses)
    expect(Object.values(repo.labels).reduce((sum, count) => sum + count, 0)).toBe(repo.labelled)
  }
  // Every label the question offers is short of 30, so the pilot is not sufficient.
  expect(distribution.support).toBe("insufficient")
})

it("29 pooled labels are insufficient, and the note names the repos and supplier", () => {
  const lines = Array.from({ length: 29 }, (_unused, index) =>
    lineOf({ id: "c" + String(index), repo: "shakti-v2", label: "one_thing" }),
  )
  const distribution = distributionOf({
    lines,
    labelSet: expandQuestion.labelSet,
    question: expandQuestion,
  })
  expect(distribution.pooled.labelled).toBe(29)
  expect(distribution.support).toBe("insufficient")
  expect(distribution.note).toContain("this one repo")
  expect(distribution.note).toContain("shakti-v2 supplies most `groups` candidates")
  expect(distribution.note).toContain("nothing here is promoted or trained")
})

it("a repo with no judgement candidate still appears in the distribution", () => {
  const lines = [lineOf({ id: "a1", repo: "one", label: "one_thing" })]
  const distribution = distributionOf({
    lines,
    labelSet: expandQuestion.labelSet,
    question: expandQuestion,
    repos: [
      { repo: "one", org: "fixture", commit: "commit-one" },
      { repo: "empty", org: "fixture", commit: "commit-empty" },
    ],
  })
  const empty = distribution.repos.find((repo) => repo.repo === "empty")
  expect(empty?.rows).toBe(0)
  expect(empty?.labelled).toBe(0)
  expect(distribution.repos.reduce((sum, repo) => sum + repo.rows, 0)).toBe(lines.length)
  expect(distribution.note).toContain("these 2 repos")
})

it("every label at 30 pooled is sufficient", () => {
  const lines = expandQuestion.labelSet.flatMap((label) =>
    Array.from({ length: 30 }, (_unused, index) =>
      lineOf({ id: label + String(index), repo: "one", label }),
    ),
  )
  const distribution = distributionOf({
    lines,
    labelSet: expandQuestion.labelSet,
    question: expandQuestion,
  })
  expect(distribution.support).toBe("sufficient")
})
