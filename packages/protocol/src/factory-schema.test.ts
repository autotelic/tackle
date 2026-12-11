/*
 * Every factory format is judged by an outside validator, not by its own TypeScript.
 *
 * One valid and one invalid fixture per type: the valid one proves the schema still
 * accepts bytes a writer produces, and the invalid one proves it is still discriminating.
 */

import type { AnySchema, ValidateFunction } from "ajv"
import { describe, expect, it } from "vitest"
import { fixtureExists, loadJson, makeAjv } from "./fixture-support.ts"

/** One schema file under `schema/factory/`, with the fixtures written for it. */
const FACTORY_TYPES = [
  "digest",
  "generation",
  "repo-ref",
  "tool-report",
  "front-door",
  "bench-spec",
  "capability-ref",
  "delivery",
  "workstream-spec",
  "preview",
  "lease",
] as const

const ajv = makeAjv()

describe("the factory schemas", () => {
  it.each(FACTORY_TYPES)("%s has both fixtures", (name) => {
    expect(fixtureExists(`schema/factory/${name}.json`), `schema for ${name}`).toBe(true)
    expect(fixtureExists(`fixtures/factory/${name}.valid.json`), `valid fixture for ${name}`).toBe(
      true,
    )
    expect(
      fixtureExists(`fixtures/factory/${name}.invalid.json`),
      `invalid fixture for ${name}`,
    ).toBe(true)
  })

  it.each(FACTORY_TYPES)("%s uses a self-describing schema id", (name) => {
    const schema = loadJson(`schema/factory/${name}.json`) as Record<string, unknown>
    expect(String(schema.$schema)).toBe("https://json-schema.org/draft/2020-12/schema")
    expect(String(schema.$id)).toBe(`https://autotelic.dev/tackle/protocol/factory/${name}.json`)
  })
})

describe.each(FACTORY_TYPES)("%s", (name) => {
  const validate: ValidateFunction = ajv.compile(
    loadJson(`schema/factory/${name}.json`) as AnySchema,
  )

  it("accepts the valid fixture", () => {
    const ok = validate(loadJson(`fixtures/factory/${name}.valid.json`))
    if (!ok) throw new Error(JSON.stringify(validate.errors))
    expect(ok).toBe(true)
  })

  it("rejects the invalid fixture", () => {
    expect(validate(loadJson(`fixtures/factory/${name}.invalid.json`))).toBe(false)
  })
})
