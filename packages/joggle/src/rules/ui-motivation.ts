import { Effect } from "effect"
import { defineRule, inScope, outcome, type Scope } from "../rule.ts"
import { attentionSignals, extractUiSites } from "../ui-sites.ts"
import type { Workspace } from "../workspace.ts"

const RULE_ID = "joggle/ui-motivation"

/**
 * The candidate half of the UI-motivation rule.
 *
 * A site is an element plus the evidence around it; whether its styling is
 * motivated is four `Choice` questions the next pass asks. Registering the
 * extractor now keeps the deterministic set visible in the census while the
 * judgement layer is still unwritten, and keeps this rule out of the model's way
 * until there is a ledger to record the answers in.
 *
 * It reports no diagnostics on purpose: without an answer every site would be an
 * unverified warning, and a run that prints every styled element has taught the
 * reader nothing. The note states how many were found and how many carry
 * attention styling, which is the funnel the judgement pass will narrow.
 */
export const uiMotivation = defineRule({
  id: RULE_ID,
  severity: "warn",
  description: "JSX sites whose styling may not be motivated by state, hierarchy or attention.",
  judged: false,
  move: "contract",
  run: Effect.fn("joggle/ui-motivation")(function* (workspace: Workspace, scope: Scope) {
    const files = workspace.files.filter((file) => inScope(scope, file.path))
    const sites = extractUiSites(files)
    if (sites.length === 0) {
      return outcome([], ["no JSX site carried a className or a component's evidence"])
    }
    const filesWithSites = new Set(sites.map((site) => site.file)).size
    const attention = sites.filter((site) => attentionSignals(site).length > 0)
    return outcome(
      [],
      [
        `${sites.length} candidate ui site(s) in ${filesWithSites} file(s); ${attention.length} carry attention styling`,
        "no question is asked yet: the judgement pass adds the four decisions and the ledger",
      ],
    )
  }),
})
