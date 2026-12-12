/*
 * The factory formats are bytes on a seam, so an outside validator judges every one of them.
 *
 * Three properties, each one a rule a writer must be able to rely on rather than a shape the
 * fixture happens to have:
 *
 * - a `Preview`'s discriminant is load-bearing: swapping `kind` without swapping the fields
 *   leaves nothing for the schema to accept;
 * - `Delivery.requires` is a set, so a writer that appends the same requirement twice is
 *   refused at the seam even though the TypeScript type is an array;
 * - a `BenchSpec` front door is a port, not an integer that happens to be near one, so `0`
 *   — what an unassigned service tends to hold — is refused.
 *
 * What this deliberately does not prove: that the TypeScript types and the schemas agree on
 * every field. Types are erased, so only a generated value can be checked; a field that the
 * schema requires and the type omits would still pass here. `factory-schema.test.ts` pins the
 * committed fixtures, and this file pins the rules a new writer is most likely to break.
 */
import type { AnySchema, ValidateFunction } from "ajv"
import { expect } from "vitest"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/vitest"
import { loadJson, makeAjv } from "./fixture-support.ts"

const ajv = makeAjv()

const compile = (name: string): ValidateFunction =>
  ajv.compile(loadJson(`schema/factory/${name}.json`) as AnySchema)

const preview = compile("preview")
const delivery = compile("delivery")
const bench = compile("bench-spec")

const hostPort = gen.record({
  kind: gen.constant("hostPort"),
  host: gen.string({ minLen: 1, maxLen: 12 }),
  port: gen.int(1, 65_535),
})

const providerUrl = gen.record({
  kind: gen.constant("providerUrl"),
  url: gen.string({ minLen: 1, maxLen: 24 }),
})

const previewOf = gen.oneOf(hostPort, providerUrl)

propTest(
  "a preview keeps its discriminant",
  property(previewOf, (candidate, cx) => {
    cx.collect(candidate.kind)
    const bytes = JSON.parse(JSON.stringify(candidate)) as Record<string, unknown>
    expect(preview(bytes), "a generated preview is accepted").toBe(true)
    const swapped = {
      ...bytes,
      kind: candidate.kind === "hostPort" ? "providerUrl" : "hostPort",
    }
    expect(preview(swapped), "a kind that disagrees with its fields is refused").toBe(false)
  }),
)

/** The committed fixture supplies the fields this property does not vary. */
const deliveryFixture = loadJson("fixtures/factory/delivery.valid.json") as Record<string, unknown>

propTest(
  "a delivery requirement appears once",
  property(gen.constantFrom("checks", "review", "human-merge"), (requirement, cx) => {
    cx.collect(requirement)
    expect(
      delivery({ ...deliveryFixture, requires: [requirement] }),
      "a single requirement is accepted",
    ).toBe(true)
    expect(
      delivery({ ...deliveryFixture, requires: [requirement, requirement] }),
      "a duplicated requirement is refused",
    ).toBe(false)
  }),
)

const benchFixture = loadJson("fixtures/factory/bench-spec.valid.json") as Record<string, unknown>

propTest(
  "a bench front door is a usable port",
  property(gen.int(1, 65_535), (port, cx) => {
    cx.collect(port === 65_535 ? "ceiling" : port === 1 ? "floor" : "middle")
    expect(bench({ ...benchFixture, frontDoor: { guestPort: port, appPort: port } })).toBe(true)
    expect(
      bench({ ...benchFixture, frontDoor: { guestPort: 0, appPort: port } }),
      "port 0 is refused",
    ).toBe(false)
  }),
)
