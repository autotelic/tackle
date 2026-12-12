import { expect, test } from "vitest"
import { foreignTouches } from "../src/factory/commit.ts"

test("a path another live workstream touched is foreign, and names its owner", () => {
  // The review-event pass that began editing permissions-owned files, as a refusal.
  const found = foreignTouches({
    paths: [
      "packages/domain/src/permissions/service.ts",
      "packages/domain/src/projects/list.ts",
      "tools/ui-catalog/MENU.md",
    ],
    owned: [{ id: "permissions-1862", paths: ["packages/domain/src/permissions/service.ts"] }],
  })
  expect(found).toEqual([
    { path: "packages/domain/src/permissions/service.ts", owner: "permissions-1862" },
  ])
})

test("generated catalogues are never an ownership claim", () => {
  expect(
    foreignTouches({
      paths: ["tools/ui-catalog/catalog.json", "docs/policy-snapshots/a.polar", "pnpm-lock.yaml"],
      owned: [{ id: "other", paths: ["tools/ui-catalog/catalog.json", "pnpm-lock.yaml"] }],
    }),
  ).toEqual([])
})
