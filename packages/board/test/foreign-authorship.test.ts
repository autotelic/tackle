import { expect, test } from "vitest"
import { foreignTouches } from "../src/factory/commit.ts"

test("a path this stream committed to is shared, not foreign", () => {
  // job_number lives in a handler both streams edit; refusing it told a stream its own file
  // belonged to someone else.
  const path = "services/rest/src/routes/openapi/handlers/projects/index.ts"
  const owned = [{ id: "projects-list-1862", paths: [path, "other.ts"] }]
  expect(foreignTouches({ paths: [path], owned }).map((entry) => entry.owner)).toEqual([
    "projects-list-1862",
  ])
  expect(foreignTouches({ paths: [path], owned, authored: [path] })).toEqual([])
  expect(foreignTouches({ paths: [path], owned, allowed: [path] })).toEqual([])
  expect(
    foreignTouches({
      paths: ["services/rest/src/a/b.ts"],
      owned: [{ id: "x", paths: ["services/rest/src/a/b.ts"] }],
      allowed: ["services/rest/src/a/*"],
    }),
  ).toEqual([])
})

test("a foreign path nobody inclines to is still refused", () => {
  const owned = [{ id: "documentation-files", paths: ["docs/a.md"] }]
  expect(foreignTouches({ paths: ["docs/a.md"], owned, authored: ["docs/b.md"] })).toEqual([
    { path: "docs/a.md", owner: "documentation-files" },
  ])
})
