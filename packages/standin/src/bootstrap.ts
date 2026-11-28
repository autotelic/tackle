/*
 * A cluster bootstrap: resample the groups, never the items.
 *
 * Items inside one repository share a structure, so an item bootstrap reports an interval
 * narrower than the evidence and turns a repository effect into a population effect. The
 * group is the unit of independence; every draw picks groups with replacement and carries
 * all of a group's items.
 *
 * The PRNG is mulberry32 with a fixed seed, so a re-run over one artifact prints the same
 * interval and a marginal result cannot be re-rolled into existence.
 */

/** A percentile interval around a point estimate, and what produced it. */
export interface ClusterInterval {
  readonly lower: number
  readonly upper: number
  readonly estimate: number
  readonly resamples: number
  /** How many distinct groups were resampled. */
  readonly groups: number
  readonly seed: number
}

/** Percentile, linearly interpolated between the two nearest order statistics. */
const quantile = (sorted: ReadonlyArray<number>, share: number): number => {
  if (sorted.length === 0) return 0
  const position = (sorted.length - 1) * share
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const low = sorted[lower] ?? 0
  const high = sorted[upper] ?? low
  return low + (high - low) * (position - lower)
}

/**
 * Resample groups and return the 2.5/97.5 percentiles of the statistic.
 *
 * `values` is aligned with `groups` item by item. A resample concatenates every value of
 * each picked group, so a group stays whole however many times it is drawn. `statistic`
 * sees the resampled values and must not read the original arrays.
 */
export const clusterBootstrap = <Value>({
  values,
  groups,
  statistic,
  resamples = 1000,
  seed = 1,
}: {
  readonly values: ReadonlyArray<Value>
  readonly groups: ReadonlyArray<string>
  readonly statistic: (sample: ReadonlyArray<Value>) => number
  readonly resamples?: number
  readonly seed?: number
}): ClusterInterval => {
  const total = Math.min(values.length, groups.length)
  if (values.length !== groups.length) {
    throw new Error(
      "clusterBootstrap needs equal-length values and groups (" +
        String(values.length) +
        "/" +
        String(groups.length) +
        ")",
    )
  }

  const indexOfGroup = new Map<string, Array<number>>()
  for (let index = 0; index < total; index += 1) {
    const group = groups[index] ?? "item/" + String(index)
    const members = indexOfGroup.get(group) ?? []
    members.push(index)
    indexOfGroup.set(group, members)
  }
  const names = [...indexOfGroup.keys()].sort((left, right) => left.localeCompare(right))
  const estimate = statistic(values)
  if (names.length === 0) {
    return {
      lower: estimate,
      upper: estimate,
      estimate,
      resamples: Math.max(1, resamples),
      groups: 0,
      seed,
    }
  }

  let state = seed >>> 0
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }

  const draws: Array<number> = []
  for (let draw = 0; draw < Math.max(1, resamples); draw += 1) {
    const sample: Array<Value> = []
    for (let step = 0; step < names.length; step += 1) {
      const at = Math.min(names.length - 1, Math.floor(random() * names.length))
      const name = names[at]
      if (name === undefined) continue
      for (const index of indexOfGroup.get(name) ?? []) {
        const value = values[index]
        if (value !== undefined) sample.push(value)
      }
    }
    draws.push(statistic(sample))
  }
  draws.sort((left, right) => left - right)
  return {
    lower: round(quantile(draws, 0.025)),
    upper: round(quantile(draws, 0.975)),
    estimate: round(estimate),
    resamples: Math.max(1, resamples),
    groups: names.length,
    seed,
  }
}

/** Twelve places, so a ratio persists as 0.5 and not 0.49999999999999994. */
const round = (value: number): number => Math.round(value * 1e12) / 1e12
