import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { attentionSignals, extractUiSites, type UiSite } from "../src/ui-sites.ts"

const fixture = (name: string): { path: string; text: string } => ({
  path: "tests/fixtures/ui-motion/" + name,
  text: readFileSync("tests/fixtures/ui-motion/" + name, "utf8"),
})

const clean = fixture("clean.tsx")
const slop = fixture("slop.tsx")
const sitesOf = (file: { path: string; text: string }): ReadonlyArray<UiSite> =>
  extractUiSites([file])
const signal = (site: UiSite, name: string): boolean => attentionSignals(site).includes(name)

describe("ui.site extraction", () => {
  test("the slop pulsing VERIFIED badge is a site with motion evidence", () => {
    const sites = sitesOf(slop)
    const badge = sites.find((site) => site.text === "VERIFIED")
    expect(badge).toBeDefined()
    expect(badge?.tag).toBe("span")
    expect(badge?.classes).toContain("animate-pulse")
    expect(badge?.state).toBe("in_flight")
    expect(signal(badge as UiSite, "motion")).toBe(true)
    expect(signal(badge as UiSite, "marketing_copy")).toBe(true)
  })

  test("the monospace numbered eyebrow is a site, not body copy", () => {
    const eyebrow = sitesOf(slop).find((site) => site.text === "01 // OVERVIEW")
    expect(eyebrow).toBeDefined()
    expect(eyebrow?.classes).toContain("font-mono")
    expect(signal(eyebrow as UiSite, "monospace")).toBe(true)
    expect(signal(eyebrow as UiSite, "uppercase")).toBe(true)
  })

  test("the purple gradient headline carries gradient and emoji evidence", () => {
    const headline = sitesOf(slop).find((site) => site.text.includes("Supercharge"))
    expect(headline).toBeDefined()
    expect(headline?.classes).toContain("bg-gradient-to-r")
    expect(headline?.classes).toContain("bg-clip-text")
    expect(signal(headline as UiSite, "gradient")).toBe(true)
    expect(signal(headline as UiSite, "emoji")).toBe(true)
  })

  test("the marketing paragraph carries emoji and marketing copy", () => {
    const copy = sitesOf(slop).find((site) => site.text.includes("world-class"))
    expect(copy).toBeDefined()
    expect(copy?.classes).toContain("text-white/80")
    expect(signal(copy as UiSite, "emoji")).toBe(true)
    expect(signal(copy as UiSite, "marketing_copy")).toBe(true)
  })

  test("nested frames are extracted with their parent, not flattened", () => {
    const nested = sitesOf(slop).filter((site) => signal(site, "nested_frame"))
    expect(nested.length).toBeGreaterThanOrEqual(2)
    for (const site of nested) {
      expect(site.parent?.classes.some((token) => token.includes("border"))).toBe(true)
    }
  })

  test("the extractor keeps the clean status table and its heading", () => {
    const sites = sitesOf(clean)
    const heading = sites.find((site) => site.text === "Service status")
    expect(heading?.tag).toBe("h2")
    expect(heading?.state).toBe("normal")
    expect(attentionSignals(heading as UiSite)).toEqual([])
    expect(sites.some((site) => site.tag === "table")).toBe(true)
    expect(sites.some((site) => site.tag === "tr")).toBe(true)
  })

  test("a clean error branch is exceptional, not decoration", () => {
    const sites = sitesOf(clean)
    const alert = sites.find((site) => site.text.includes("Run failed"))
    expect(alert).toBeDefined()
    expect(alert?.state).toBe("exceptional")
    expect(attentionSignals(alert as UiSite)).toEqual([])
  })

  test("no clean site is flagged as attention styling", () => {
    // The control: a status table, an error alert and functional copy spend no
    // movement, gradient, mono eyebrow or marketing register, so the extractor
    // must not mark them as the thing the judgement pass asks about.
    for (const site of sitesOf(clean)) {
      expect(attentionSignals(site), site.file + ":" + site.line + " " + site.text).toEqual([])
    }
  })

  test("sites come back in file then line order", () => {
    const sites = extractUiSites([slop, clean])
    const keys = sites.map((site) => site.file + ":" + String(site.line).padStart(6, "0"))
    expect([...keys].sort()).toEqual(keys)
    expect(new Set(sites.map((site) => site.file)).size).toBe(2)
  })

  test("a site carries the heading and siblings that give it context", () => {
    const sites = sitesOf(clean)
    const badgeRow = sites.find((site) => site.tag === "tr")
    expect(badgeRow?.nearestHeading).toBe("Service status")
    const firstCell = sites.find((site) => site.text === "Service")
    expect(firstCell?.nearestHeading).toBe("Service status")
    expect(firstCell?.parent?.tag).toBe("tr")
    expect(firstCell?.siblings.some((sibling) => sibling.text === "Status")).toBe(true)
  })
})
