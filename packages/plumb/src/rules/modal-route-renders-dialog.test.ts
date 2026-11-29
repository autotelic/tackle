import { fileURLToPath } from "node:url"

import { RuleTester } from "oxlint/plugins-dev"
import { describe, expect, it } from "vitest"
import fc from "fast-check"

import { routeIdOf } from "../shared/route-modules.ts"
import { testableRule, wireRuleTester } from "../testing/testable-rule.ts"
import { isModalRouteId, modalRouteRendersDialogRule } from "./modal-route-renders-dialog.ts"

wireRuleTester({ describe, it })

const ROUTES = fileURLToPath(new URL("../../test/fixtures/routes/app/routes", import.meta.url))

const DIALOGS = ["ShaktiDialog", "ModalForm.Dialog", "Dialog"]

const options = [{ routes: ROUTES, dialogs: DIALOGS }]

function fixture(path: string): string {
  return ROUTES + "/" + path
}

const tester = new RuleTester()

tester.run(
  "modal-route-renders-dialog",
  // SAFETY: bridging the two Rule declarations is the adapter's documented purpose.
  testableRule(modalRouteRendersDialogRule) as never,
  {
    valid: [
      {
        code: 'import { Dialog } from "@/components/ui/dialog"; export default function Route() { return <Dialog open>New</Dialog> }',
        filename: fixture("orders.new.modal.tsx"),
        options: [{ dialogs: DIALOGS }],
      },
      {
        code: 'import { Dialog as D } from "@/components/ui/dialog"; export default function Route() { return <D open /> }',
        filename: fixture("orders.alias.modal.tsx"),
        options,
      },
      {
        code: 'import { ModalForm } from "@/components/forms/modal-form"; export default function Route() { return <ModalForm.Dialog open /> }',
        filename: fixture("orders.dotted.modal.tsx"),
        options,
      },
      {
        code: 'import { createElement } from "react"; import { Dialog } from "@/components/ui/dialog"; export default function Route() { return createElement(Dialog, { open: true }) }',
        filename: fixture("orders.createElement.modal.tsx"),
        options,
      },
      {
        code: 'import { Dialog } from "@/components/ui/dialog"; export default function Route() { return <Dialog open>Create</Dialog> }',
        filename: fixture("settings_.manage-users_.$id.create.modal.tsx"),
        options,
      },
      {
        code: "export default function Route() { return <main>Not a route</main> }",
        filename: fixture("components/orders.modal.tsx"),
        options,
      },
      {
        code: "export default function Route() { return <main>Edit</main> }",
        filename: fixture("orders.edit.modal.tsx"),
        options: [{ routes: ROUTES, dialogs: [] }],
      },
    ],
    invalid: [
      {
        code: "export default function Route() { return <main>Edit</main> }",
        filename: fixture("orders.edit.modal.tsx"),
        options,
        errors: [
          {
            messageId: "noDialog",
            data: {
              file: "test/fixtures/routes/app/routes/orders.edit.modal.tsx",
              dialogs: "ShaktiDialog, ModalForm.Dialog, Dialog",
            },
          },
        ],
      },
      {
        code: 'import { ModalForm } from "@/components/forms/modal-form"; export default function Route() { return <ModalForm open /> }',
        filename: fixture("orders.modalform-only.modal.tsx"),
        options,
        errors: [{ messageId: "noDialog" }],
      },
      {
        code: "export default function Route() { return <main>{/* <Dialog open /> */}Edit</main> }",
        filename: fixture("orders.comment.modal.tsx"),
        options,
        errors: [{ messageId: "noDialog" }],
      },
      {
        code: "export default function Route() { return <main>Edit</main> }",
        filename: fixture("orders.folder.modal/route.tsx"),
        options,
        errors: [{ messageId: "noDialog" }],
      },
    ],
  },
)

it("prints the finding verbatim", () => {
  expect(modalRouteRendersDialogRule.meta?.messages?.noDialog).toBe(
    "modal route cannot render: {{file}} renders no configured dialog (expected one of {{dialogs}})",
  )
})

it("recognizes every generated modal route id", () => {
  fc.assert(
    fc.property(fc.stringMatching(/^[a-z][a-z0-9_-]*$/u), (stem) => {
      const id = routeIdOf({ filename: ROUTES + "/" + stem + ".modal.tsx", routesDir: ROUTES })
      return id !== undefined && isModalRouteId(id)
    }),
  )
})
