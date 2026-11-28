import { describe, expect, test } from "vitest"
import { clusterBootstrap } from "./bootstrap.ts"

interface Value {
  readonly group: string
  readonly id: number
}

/*
 * The bootstrap's two promises: the same artifact prints the same interval, and the
 * resampling unit is the group. The second is checked by capturing every draw and
 * asserting each group arrives whole -- its count is always a multiple of its size.
 */

const valuesOf = (sizes: ReadonlyArray<number>): ReadonlyArray<Value> =>
  sizes.flatMap((size, group) =>
    Array.from({ length: size }, (_, id) => ({ group: String(group), id })),
  )

describe("the cluster bootstrap is deterministic", () => {
  test("two runs with the same seed are identical", () => {
    const values = valuesOf([2, 3, 1, 4, 2])
    const groups = values.map((value) => value.group)
    const statistic = (sample: ReadonlyArray<Value>): number =>
      sample.reduce((total, value) => total + value.id, 0) / Math.max(1, sample.length)
    const first = clusterBootstrap({ values, groups, statistic, seed: 7 })
    const second = clusterBootstrap({ values, groups, statistic, seed: 7 })
    expect(second).toEqual(first)
    expect(first.groups).toBe(5)
    expect(first.resamples).toBe(1000)
  })
})

describe("the bootstrap resamples groups, not items", () => {
  test("every draw carries each group whole", () => {
    const sizes = [2, 3, 1, 4, 2]
    const values = valuesOf(sizes)
    const groups = values.map((value) => value.group)
    const seen: Array<ReadonlyArray<number>> = []
    clusterBootstrap({
      values,
      groups,
      statistic: (sample) => {
        const counts = [0, 0, 0, 0, 0]
        for (const value of sample) {
          const at = Number(value.group)
          counts[at] = (counts[at] ?? 0) + 1
        }
        seen.push(counts)
        return counts.reduce((total, count) => total + count, 0)
      },
      resamples: 100,
      seed: 3,
    })
    // The estimate is one extra call on the original table; the rest are resamples.
    expect(seen.slice(1)).toHaveLength(100)
    for (const counts of seen) {
      for (let group = 0; group < sizes.length; group += 1) {
        expect((counts[group] ?? 0) % (sizes[group] ?? 1)).toBe(0)
      }
    }
  })

  test("the interval brackets the point estimate's neighbourhood", () => {
    const values = valuesOf([1, 1, 1, 1, 1, 1, 1, 1])
    const groups = values.map((value, index) => (index % 2 === 0 ? "low" : "high"))
    const statistic = (sample: ReadonlyArray<Value>): number =>
      sample.some((value) => value.group === "1") ? 1 : 0
    const interval = clusterBootstrap({ values, groups, statistic, resamples: 100, seed: 2 })
    expect(interval.lower).toBeLessThanOrEqual(interval.estimate)
    expect(interval.upper).toBeGreaterThanOrEqual(interval.estimate)
    expect(interval.lower).toBeGreaterThanOrEqual(0)
    expect(interval.upper).toBeLessThanOrEqual(1)
  })
})
