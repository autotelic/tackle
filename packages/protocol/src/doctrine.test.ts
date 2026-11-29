import fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
  decodeDoctrine,
  decodeLayer,
  decodeRegistry,
  LAYER_ROLES,
  type Doctrine,
  type Layer,
  type Registry,
} from "./doctrine.ts"
import { loadJson } from "./fixture-support.ts"

/*
 * The doctrine is authored policy, so the properties worth pinning are round-trip (a valid
 * record reads back unchanged), refusal (an unknown role or a wrong type is a miss, not a
 * partial policy), and tolerance (a field a newer writer added does not break an older
 * reader).
 */

const optionalBoolean = fc.option(fc.boolean(), { nil: undefined })

const layerArb: fc.Arbitrary<Layer> = fc
  .record({
    id: fc.string({ minLength: 1 }),
    paths: fc.array(fc.string(), { minLength: 1 }),
    role: fc.constantFrom(...LAYER_ROLES),
    requires: fc.array(fc.string()),
    composes: fc.array(fc.string()),
    htmlAllowed: optionalBoolean,
    stateAllowed: optionalBoolean,
  })
  .map(({ htmlAllowed, stateAllowed, ...rest }) => ({
    ...rest,
    ...(htmlAllowed === undefined ? {} : { htmlAllowed }),
    ...(stateAllowed === undefined ? {} : { stateAllowed }),
  }))

const registryArb: fc.Arbitrary<Registry> = fc
  .record({
    source: fc.string({ minLength: 1 }),
    vendored: fc.array(fc.string()),
    inventory: fc.option(fc.array(fc.string()), { nil: undefined }),
  })
  .map(({ inventory, ...rest }) => ({
    ...rest,
    ...(inventory === undefined ? {} : { inventory }),
  }))

const doctrineArb: fc.Arbitrary<Doctrine> = fc.record({
  layers: fc.array(layerArb),
  registry: registryArb,
  hoist: fc.integer({ min: 1, max: 12 }),
})

describe("decodeDoctrine", () => {
  it("round-trips every generated doctrine", () => {
    fc.assert(
      fc.property(doctrineArb, (doctrine) => {
        expect(decodeDoctrine(doctrine)).toEqual(doctrine)
      }),
    )
  })

  it("accepts the golden record", () => {
    expect(decodeDoctrine(loadJson("fixtures/doctrine/golden.json"))).toBeDefined()
  })

  it("degrades the malformed record to silence", () => {
    expect(decodeDoctrine(loadJson("fixtures/doctrine/malformed.json"))).toBeUndefined()
  })

  it("never throws on arbitrary JSON", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(() => decodeDoctrine(value)).not.toThrow()
      }),
    )
  })

  it("ignores a field a newer writer added", () => {
    const golden = loadJson("fixtures/doctrine/golden.json") as Record<string, unknown>
    expect(decodeDoctrine({ ...golden, futureField: true })).toBeDefined()
  })
})

describe("decodeLayer", () => {
  it("refuses a role outside the closed set", () => {
    fc.assert(
      fc.property(layerArb, fc.string(), (layer, role) => {
        if ((LAYER_ROLES as ReadonlyArray<string>).includes(role)) return
        expect(decodeLayer({ ...layer, role })).toBeUndefined()
      }),
    )
  })

  it("refuses a present optional field of the wrong type", () => {
    const layer = { id: "atoms", paths: ["src/ui"], role: "atom", requires: [], composes: [] }
    expect(decodeLayer({ ...layer, htmlAllowed: "yes" })).toBeUndefined()
    expect(decodeLayer({ ...layer, stateAllowed: "yes" })).toBeUndefined()
  })

  it("refuses a layer with no paths", () => {
    expect(decodeLayer({ id: "atoms", paths: [], role: "atom", requires: [], composes: [] })).toBe(
      undefined,
    )
  })
})

describe("decodeRegistry", () => {
  it("round-trips every generated registry", () => {
    fc.assert(
      fc.property(registryArb, (registry) => {
        expect(decodeRegistry(registry)).toEqual(registry)
      }),
    )
  })

  it("refuses an inventory that is not a string array", () => {
    expect(decodeRegistry({ source: "shadcn", vendored: [], inventory: [1] })).toBeUndefined()
  })
})
