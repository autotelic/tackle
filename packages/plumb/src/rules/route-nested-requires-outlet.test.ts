import { fileURLToPath } from "node:url"

import { RuleTester } from "oxlint/plugins-dev"
import { describe, expect, it } from "vitest"
import fc from "fast-check"

import { parentPrefixes } from "../shared/route-modules.ts"
import { testableRule, wireRuleTester } from "../testing/testable-rule.ts"
import { mentionsOutlet, routeNestedRequiresOutletRule } from "./route-nested-requires-outlet.ts"

wireRuleTester({ describe, it })

const ROUTES = fileURLToPath(new URL("../../test/fixtures/routes/app/routes", import.meta.url))

const options = [{ routes: ROUTES }]

function fixture(path: string): string {
  return ROUTES + "/" + path
}

const tester = new RuleTester()

tester.run(
  "route-nested-requires-outlet",
  // SAFETY: bridging the two Rule declarations is the adapter's documented purpose.
  testableRule(routeNestedRequiresOutletRule) as never,
  {
    valid: [
      {
        code: "export {}",
        filename: fixture("finance_.payroll.commission-breakdown.modal.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("_auth.login.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("aliased.view.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("hook.view.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("legacy.account.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("settings_.manage-users_.$id/schema.ts"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("orphan.tsx"),
        options,
      },
      {
        code: "export {}",
        filename: fixture("settings_.manage-users_.$id/route.tsx"),
        options,
      },
    ],
    invalid: [
      {
        code: "export {}",
        filename: fixture("settings_.manage-users_.$id.grants.new.modal.tsx"),
        errors: [
          {
            messageId: "missingOutlet",
            data: {
              parent: "test/fixtures/routes/app/routes/settings_.manage-users_.$id/route.tsx",
            },
          },
        ],
      },
      {
        code: "export {}",
        filename: fixture("_admin.users.tsx"),
        options,
        errors: [{ messageId: "missingOutlet" }],
      },
      {
        code: "export {}",
        filename: fixture("billing.invoices.tsx"),
        options,
        errors: [{ messageId: "missingOutlet" }],
      },
      {
        code: "export {}",
        filename: fixture("stringed.page.tsx"),
        options,
        errors: [{ messageId: "missingOutlet" }],
      },
    ],
  },
)

it("prints the finding verbatim", () => {
  expect(routeNestedRequiresOutletRule.meta?.messages?.missingOutlet).toBe(
    "nested route cannot render: parent {{parent}} renders no <Outlet/>",
  )
})

it("every parent prefix ends on a segment boundary, longest first", () => {
  fc.assert(
    fc.property(
      fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]*$/u), { minLength: 1, maxLength: 6 }),
      (segments) => {
        const id = segments.join(".")
        const prefixes = parentPrefixes(id)
        if (segments.length === 1) return prefixes.length === 0
        return (
          prefixes.length === segments.length - 1 &&
          prefixes.every((prefix) => {
            const boundary = id[prefix.length]
            return id.startsWith(prefix) && (boundary === "." || boundary === "/")
          })
        )
      },
    ),
  )
})

it("Outlet in a comment or literal is not a render", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("// Outlet", "/* Outlet */", '"Outlet"', "'Outlet'", "`Outlet`"), {
        minLength: 1,
        maxLength: 5,
      }),
      (fragments) => {
        return !mentionsOutlet(fragments.join("\n"))
      },
    ),
  )
})

it("Outlet in code is a render, whatever surrounds it", () => {
  fc.assert(
    fc.property(
      fc.string(),
      fc.constantFrom(
        "<Outlet />",
        "<Outlet/>",
        "createElement(Outlet)",
        "Outlet.Root",
        "useOutlet()",
        "MyOutletWrapper",
      ),
      (noise, tag) => {
        return mentionsOutlet("\n" + tag + "\n" + noise)
      },
    ),
  )
})
