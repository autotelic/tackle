/* oxlint-disable plumb-effect/no-service-constructor-imports, plumb/require-safety-comment-for-type-assertion, plumb/no-reinterpret-cast, plumb/no-unsafe-dictionary-type -- a property test reads committed JSON fixtures and hands them to AJV; `makeAjv` is a test helper, not an Effect service, and the parsed values are exactly the untyped bytes the validator is there to judge. */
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
 *
 * It runs on `node:test`, not Bun: a property is deterministic, so the one runtime every
 * checkout already has is enough. Only the model tests need tear's simulator, which runs
 * TypeScript through Bun.
 */
import assert from "node:assert/strict"
import type { AnySchema, ValidateFunction } from "ajv"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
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
    assert.equal(preview(bytes), true, "a generated preview is accepted")
    const swapped = {
      ...bytes,
      kind: candidate.kind === "hostPort" ? "providerUrl" : "hostPort",
    }
    assert.equal(preview(swapped), false, "a kind that disagrees with its fields is refused")
  }),
)

/** The committed fixture supplies the fields this property does not vary. */
const deliveryFixture = loadJson("fixtures/factory/delivery.valid.json") as Record<string, unknown>

propTest(
  "a delivery requirement appears once",
  property(gen.constantFrom("checks", "review", "human-merge"), (requirement, cx) => {
    cx.collect(requirement)
    assert.equal(
      delivery({ ...deliveryFixture, requires: [requirement] }),
      true,
      "a single requirement is accepted",
    )
    assert.equal(
      delivery({ ...deliveryFixture, requires: [requirement, requirement] }),
      false,
      "a duplicated requirement is refused",
    )
  }),
)

const benchFixture = loadJson("fixtures/factory/bench-spec.valid.json") as Record<string, unknown>

propTest(
  "a bench front door is a usable port",
  property(gen.int(1, 65_535), (port, cx) => {
    const bucket = (candidate: number): string => {
      if (candidate === 65_535) return "ceiling"
      if (candidate === 1) return "floor"
      return "middle"
    }
    cx.collect(bucket(port))
    assert.equal(bench({ ...benchFixture, frontDoor: { guestPort: port, appPort: port } }), true)
    assert.equal(
      bench({ ...benchFixture, frontDoor: { guestPort: 0, appPort: port } }),
      false,
      "port 0 is refused",
    )
  }),
)
