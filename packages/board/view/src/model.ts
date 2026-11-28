import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"

import { Message, type Model } from "./main.ts"

/*
 * /model — what the programme has actually measured.
 *
 * The page is an argument in five moves: the question, the shapes that matter, the corpus that
 * had to be repaired twice, the gates, and the pilot that came back underpowered. Every number
 * on it is copied from an artifact in the repository (docs/standin/**, docs/joggle-in-the-room.md)
 * and the interactions only re-project those numbers — nothing here computes a new one.
 */

type Content = View.Input<Message, any>

/* -------------------------------------------------------------------------- */
/* The data, copied from the artifacts                                            */
/* -------------------------------------------------------------------------- */

interface Arm {
  readonly id: "prior" | "stump" | "linear" | "calibrated"
  readonly name: string
  readonly detail: string
  readonly macro: number
  readonly minority: number
}

const ARMS: ReadonlyArray<Arm> = [
  {
    id: "prior",
    name: "prior",
    detail: "always the majority label",
    macro: 0.5,
    minority: 0,
  },
  {
    id: "stump",
    name: "stump",
    detail: "best single feature, fitted out-of-fold",
    macro: 0.456,
    minority: 0.138,
  },
  {
    id: "linear",
    name: "linear",
    detail: "logistic regression, cut at 0.5",
    macro: 0.522,
    minority: 0.586,
  },
  {
    id: "calibrated",
    name: "linear, calibrated",
    detail: "per-fold cut chosen on the training folds",
    macro: 0.534,
    minority: 0.552,
  },
]

interface ShapeRow {
  readonly labels: string
  readonly kind: "Classify" | "Rate" | "Noul"
  readonly n: number
  readonly influence: number
  readonly fragility: number | null
}

/** The 73-shape ablation, top rows. Influence = findings moved by the majority; fragility = by a minority. */
const SHAPES: ReadonlyArray<ShapeRow> = [
  { labels: "anthropomorphism · antithesis · compression", kind: "Classify", n: 33, influence: 5, fragility: 41 },
  { labels: "detect_only · not_an_invariant · repair_path", kind: "Classify", n: 702, influence: 3, fragility: 109 },
  { labels: "already_named · coincidental · one_concept", kind: "Classify", n: 104, influence: 3, fragility: 3 },
  { labels: "noul (remedy pair)", kind: "Noul", n: 2338, influence: 1, fragility: null },
  { labels: "legitimate_local · not_a_derivation · reimplements", kind: "Classify", n: 1753, influence: 1, fragility: 189 },
  { labels: "leave_it · merge · move · share_a_contract · split", kind: "Classify", n: 638, influence: 0, fragility: 0 },
  { labels: "meaningfully_better · no_difference", kind: "Rate", n: 702, influence: 0, fragility: 0 },
  { labels: "domain_logic · infrastructure · input_adaptation", kind: "Classify", n: 494, influence: 0, fragility: 0 },
  { labels: "no_issue · stale_reference · wrong_behavior", kind: "Classify", n: 2436, influence: 0, fragility: 355 },
  { labels: "allowed · must_be_current · not_a_projection", kind: "Classify", n: 1236, influence: 0, fragility: 255 },
]

interface CorpusStep {
  readonly version: string
  readonly items: string
  readonly problem: string
  readonly fix: string
}

const CORPUS: ReadonlyArray<CorpusStep> = [
  {
    version: "v1",
    items: "100 items · 50 / 50 / 25 recipes",
    problem: "one structural feature solved it: `numbers > 1` separated 64% of a balanced split",
    fix: "regenerate with zero-literal violations and near-misses that share the signature",
  },
  {
    version: "v2",
    items: "120 items · 40 per family",
    problem: "uninformative by collapse: 30 of 62 feature columns constant",
    fix: "a diversity gate: 70% of columns must vary, and every feature family must vary",
  },
  {
    version: "v3",
    items: "120 items · hash 3a04271c51e9fba0",
    problem: "none — separability 0.50 and diversity 0.81",
    fix: "the corpus a head may be trained on",
  },
]

interface GateRow {
  readonly name: string
  readonly verdict: "pass" | "refuse" | "pilot"
  readonly detail: string
}

const GATES: ReadonlyArray<GateRow> = [
  { name: "separability", verdict: "pass", detail: "no single feature beats chance, out-of-fold" },
  { name: "diversity", verdict: "pass", detail: "125 of 173 columns vary on natural states" },
  { name: "leak / purity", verdict: "pass", detail: "no feature reconstructs the label; forbidden empty" },
  { name: "fidelity, gate A", verdict: "pass", detail: "macro ≥ 0.90 and minority ≥ 0.70, else refuse" },
  { name: "promotion", verdict: "refuse", detail: "no head manifest; the gate exits non-zero" },
  { name: "pre-registration", verdict: "pilot", detail: "draft, unsignable until the split hashes exist" },
]

const VERDICT = {
  verdict: "signal_below_bar",
  modifier: "underpowered",
  minorityCi: "[0.214, 0.607]",
  groups: 7,
  margin: 0.05,
}

/* -------------------------------------------------------------------------- */
/* Small drawing helpers                                                          */
/* -------------------------------------------------------------------------- */

const pct = (value: number): string => (value * 100).toFixed(1) + "%"

const bar = (h: Html.H<Message>, label: string, value: number, max: number, cls: string) =>
  h.div
    .class("mv-bar-row")
    .children(
      h.span.class("mv-bar-label").children(label),
      h.div
        .class("mv-bar-track")
        .children(
          h.div
            .class("mv-bar-fill " + cls)
            .style({ width: String(Math.max(1, Math.round((value / max) * 100))) + "%" }),
        ),
      h.span.class("mv-bar-value").children(pct(value)),
    )

const chip = (h: Html.H<Message>, verdict: GateRow["verdict"]) =>
  h.span.class("mv-chip " + verdict).children(
    verdict === "pass" ? "pass" : verdict === "refuse" ? "refuses" : "pilot",
  )

/* -------------------------------------------------------------------------- */
/* The page                                                                       */
/* -------------------------------------------------------------------------- */

export const modelView = (h: Html.H<Message>, model: Model) => {
  const arm = ARMS.find((entry) => entry.id === model.modelArm) ?? ARMS[0]!
  const sorted = [...SHAPES].sort((left, right) => {
    if (model.modelSort === "fragility")
      return (right.fragility ?? -1) - (left.fragility ?? -1)
    if (model.modelSort === "n") return right.n - left.n
    return right.influence - left.influence
  })
  const floor = model.modelFloor ?? 0
  const rows = sorted.filter((row) => row.influence >= floor)
  const max = 0.65

  return h.div
    .class("mv-root")
    .children(
      /* ---------- the claim ---------- */
      h.header
        .class("mv-hero")
        .children(
          h.p.class("mv-kicker").children("batten · a local judgment instrument"),
          h.h1.children("A small model that answers the questions joggle actually asks."),
          h.p.class("mv-lede").children(
            "Not a smaller Jev. A decision instrument fitted to one repository's questions, " +
              "shipped with the corpus that proves it and a gate that refuses to promote without the numbers.",
          ),
          h.div
            .class("mv-hero-facts")
            .children(
              h.div.class("mv-fact").children(
                h.span.class("mv-fact-value").children("8 / 32"),
                h.span.class("mv-fact-label").children("findings that move when every judgement is ablated"),
              ),
              h.div.class("mv-fact").children(
                h.span.class("mv-fact-value").children("137"),
                h.span.class("mv-fact-label").children("minority answers that carry the influence"),
              ),
              h.div.class("mv-fact").children(
                h.span.class("mv-fact-value").children("0.586"),
                h.span.class("mv-fact-label").children("teacher minority recall the linear arm recovers"),
              ),
            ),
        ),

      /* ---------- the shapes ---------- */
      h.section.class("mv-section").children(
        h.div.class("mv-section-head").children(
          h.h2.children("Which questions are worth a head"),
          h.p.class("mv-note").children(
            "Influence decides keep-or-delete. Frequency decides train-or-don't. This table is influence.",
          ),
        ),
        h.div.class("mv-controls").children(
          h.div.class("mv-control").children(
            h.span.class("mv-control-label").children("sort"),
            ...(["influence", "fragility", "n"] as const).map((key) =>
              h.button
                .class("mv-toggle" + (model.modelSort === key ? " on" : ""))
                .on("click", Message.ModelSort({ key }))
                .children(key),
            ),
          ),
          h.div.class("mv-control").children(
            h.span.class("mv-control-label").children("influence floor"),
            ...([0, 1, 3] as const).map((value) =>
              h.button
                .class("mv-toggle" + (floor === value ? " on" : ""))
                .on("click", Message.ModelFloor({ value }))
                .children(value === 0 ? "all" : "≥" + value),
            ),
          ),
        ),
        h.div
          .class("mv-table")
          .children(
            h.div.class("mv-tr mv-th").children(
              h.span.class("mv-td labels").children("question"),
              h.span.class("mv-td num").children("answers"),
              h.span.class("mv-td num").children("influence"),
              h.span.class("mv-td num").children("fragility"),
            ),
            ...rows.map((row) =>
              h.div.class("mv-tr").children(
                h.span.class("mv-td labels").children(
                  h.span.class("mv-kind " + row.kind.toLowerCase()).children(row.kind),
                  row.labels,
                ),
                h.span.class("mv-td num").children(String(row.n)),
                h.span.class("mv-td num" + (row.influence > 0 ? " hot" : "")).children(String(row.influence)),
                h.span.class("mv-td num" + ((row.fragility ?? 0) > 100 ? " warn" : "")).children(
                  row.fragility === null ? "—" : String(row.fragility),
                ),
              ),
            ),
          ),
        h.p.class("mv-footnote").children(
          "Fragility is the other test: the same shape at a minority label. " +
            "`no_issue` has influence 0 and fragility 355 — it changes nothing when it shrugs and " +
            "355 findings when it is wrong.",
        ),
      ),

      /* ---------- the corpus ---------- */
      h.section.class("mv-section").children(
        h.div.class("mv-section-head").children(
          h.h2.children("The corpus had to be repaired twice"),
          h.p.class("mv-note").children(
            "A training set that can be solved by one structural fact is a generator artifact, not a task.",
          ),
        ),
        h.div
          .class("mv-corpus")
          .children(
            ...CORPUS.map((step) =>
              h.div.class("mv-corpus-step").children(
                h.div.class("mv-corpus-head").children(
                  h.span.class("mv-corpus-version").children(step.version),
                  h.span.class("mv-corpus-items").children(step.items),
                ),
                h.p.class("mv-corpus-problem").children(step.problem),
                h.p.class("mv-corpus-fix").children(step.fix),
              ),
            ),
          ),
      ),

      /* ---------- the pilot ---------- */
      h.section.class("mv-section").children(
        h.div.class("mv-section-head").children(
          h.h2.children("The pilot, and what it refuses to claim"),
          h.p.class("mv-note").children(
            "reversal, natural candidates from 8 repos and 6 orgs, teacher-labelled, leave-one-repo-out.",
          ),
        ),
        h.div.class("mv-controls").children(
          ...ARMS.map((entry) =>
            h.button
              .class("mv-arm" + (arm.id === entry.id ? " on" : ""))
              .on("click", Message.ModelArm({ arm: entry.id }))
              .children(
                h.span.class("mv-arm-name").children(entry.name),
                h.span.class("mv-arm-detail").children(entry.detail),
              ),
          ),
        ),
        h.div.class("mv-bars").children(
          bar(h, "macro recall", arm.macro, max, "macro"),
          bar(h, "minority recall", arm.minority, max, "minority"),
        ),
        h.div.class("mv-verdict").children(
          h.span.class("mv-verdict-name").children(VERDICT.verdict),
          h.span.class("mv-verdict-mod").children(VERDICT.modifier),
          h.span.class("mv-verdict-detail").children(
            "minority CI " + VERDICT.minorityCi + " over " + VERDICT.groups + " groups · margin " + VERDICT.margin,
          ),
        ),
        h.p.class("mv-footnote").children(
          "Two independent models found minority signal and neither was calibrated. " +
            "The prior scores 0.500 macro by construction, so this is a real association with a wide interval, not a product.",
        ),
      ),

      /* ---------- the gates ---------- */
      h.section.class("mv-section").children(
        h.div.class("mv-section-head").children(
          h.h2.children("The gates"),
          h.p.class("mv-note").children("A gate that has never said no is a print statement."),
        ),
        h.div
          .class("mv-gates")
          .children(
            ...GATES.map((gate) =>
              h.div.class("mv-gate").children(
                chip(h, gate.verdict),
                h.span.class("mv-gate-name").children(gate.name),
                h.span.class("mv-gate-detail").children(gate.detail),
              ),
            ),
          ),
      ),

      /* ---------- what is next ---------- */
      h.section.class("mv-section mv-next").children(
        h.h2.children("What the next pass has to settle"),
        h.ul.class("mv-list").children(
          h.li.children("Gather low-discipline application repos until five carry both labels with ≥5 each — the population this rule is for."),
          h.li.children("Run the 26B decision model on the same 178 items as a ceiling: is 0.534 close to the best available, or far from it?"),
          h.li.children("Keep the question judged, not trained, until support exists; delete the head, never the rule."),
        ),
      ),
    )
}
