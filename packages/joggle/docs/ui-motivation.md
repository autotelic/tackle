# UI motivation

A visual change is not a style preference. It is a move made against a state of the
interface, and it is either motivated or it is not. This document is the contract for
judging a **site** — one JSX element plus the evidence around it — on that question.
Joggle asks the model four primitive questions about a site and code decides what the
answers mean. There is no question that returns a sentence, and no rule that guesses
what a site is "for" from its classes alone.

The work is deliberately split in two passes:

1. **Extract** (this pass). A deterministic rule walks the workspace's JSX, decides which
   elements are *candidate sites*, and emits a `ui.site` evidence envelope. No model, no
   ledger, no dispositions beyond "this is a site and worth asking about".
2. **Judge** (next pass). The candidates are presented to the model as `Choice`
   questions, the raw answers are recorded in the ledger, and the dispositions below are
   applied by code.

Keeping extraction deterministic is the point. A candidate list that moves when a model
moves cannot be cached, cannot be diffed, and cannot be ratcheted.

## The motivated-move philosophy

Every styled element should be traceable to a reason:

- **Contract** — the element states something the user needs to know: a status, an
  error, a count, the result of an action. The styling makes that state legible.
- **Combine** — the element groups things that belong together, so one heading, border,
  or frame replaces many. The styling removes structure rather than adding it.
- **Expand** — the element draws attention to something that changed or is in flight.
  Motion, emphasis, and accent are spent here, briefly.

A move that cannot be named as one of the three is decoration. Decoration is not
forbidden; unmotivated decoration that competes with state is. The distinction is not
aesthetic — a pulsing badge and a settled status label can look equally "designed",
but only one of them is doing a job the interface needs.

Motive is therefore judged, not inferred. `decoration` is a legitimate answer, not a
failure; the disposition decides what it costs in this file.

## The evidence envelope

A site is a plain object. It is the only thing the judgement pass sees, so it has to
carry enough context to answer without re-parsing the workspace:

```
ui.site = {
  file,           // workspace-relative path, POSIX separators
  line,           // 1-based line of the opening tag
  tag,            // JSX tag name as written ("div", "Badge", "motion.div")
  classes,        // className tokens, split, string literals only
  text,           // direct JSX text content, whitespace-collapsed
  nearestHeading, // text of the closest preceding heading in the file, or null
  parent,         // { tag, classes } of the enclosing element, or null at the root
  siblings,       // [{ tag, classes, text }] of the parent's other children
  state,          // the deterministic state hint (see below)
  catalog,        // [{ component, classes }] the known design-system vocabulary
}
```

`text` is what the user reads; `classes` is what the author wrote; `parent` and
`siblings` are what the element competes with. `nearestHeading` is the local claim the
element sits under — the difference between an eyebrow that introduces a section and
one that repeats the page title. `catalog` is the design-system vocabulary the workspace
declares, so a judged answer can distinguish "a component from the catalog, used" from
"a div wearing the component's tailwind".

`state` is a deterministic hint, not a judgement:

- `exceptional` — the element is inside or adjacent to an error/empty/loading branch,
  or its text matches a known failure vocabulary.
- `in_flight` — the element is conditionally rendered on a pending/loading flag, or
  carries a known transition/animation utility.
- `normal` — the element renders on the ordinary path.
- `none` — the extractor cannot tell (fragment root, computed className, spread props).

`state` narrows the question; it never answers it. An animated element is `in_flight`
whether it is a legitimately pending spinner or a pulsing badge that never settles.

## The four dimensions

Four `Choice` questions, all over the same evidence, all batched together:

### `motive`

What does this element's styling do for the user?

- `communicates_state` — the visual carries information (status, error, progress) that
  would otherwise be missing or textual.
- `communicates_hierarchy` — the visual establishes rank: this is a title, a section, a
  subordinate group.
- `directs_attention` — the visual points at something the user should look at now.
- `decoration` — the visual carries no information the user needs.
- `unclear` — the evidence is insufficient; ask no further question, record `unclear`.

### `state`

Is the element's visual intensity earned by the state it reports?

- `exceptional` — the emphasis is reserved for an error, empty, or degraded state.
- `in_flight` — the emphasis marks something that is actually pending.
- `normal` — the emphasis is on the ordinary path.
- `none` — no emphasis to justify.

### `voice`

What register is the element's copy in?

- `functional` — names the thing and what it does ("Retry", "2 failed").
- `marketing` — persuades ("Supercharge your workflow", "VERIFIED").
- `context_leak` — internal or implementation language reaches the user ("TODO",
  "v2", "01 // OVERVIEW", raw enums).
- `repeats_control` — the label restates a control that is already visible.
- `unclear` — no recoverable copy.

### `container`

What structural job is the element's framing doing?

- `hierarchy` — one frame establishes rank that the content needs.
- `grouping` — one frame holds things that belong together.
- `redundant_frame` — the frame repeats a boundary the parent already draws.
- `card_inception` — a card inside a card inside a card, each adding only a border.
- `unclear` — not a container.

## Dispositions are code

The model answers four enum questions. It never says what to do. Disposition is a
pure function of the answers, the `state` hint, and the site's position:

| answers | disposition |
| --- | --- |
| `motive=decoration`, `state=normal` | `demote` — the styling costs attention and buys nothing |
| `motive=decoration`, `state=in_flight` | `settle` — emphasis that never resolves is an animation budget leak |
| `motive=communicates_state`, `state=exceptional` | `keep` — emphasis is earned |
| `motive=communicates_hierarchy`, any | `keep` — rank is information |
| `motive=directs_attention`, `state=in_flight` | `keep` — one shot at the change |
| `motive=directs_attention`, `state=normal` | `review` — permanent attention is a policy question, not this file's |
| `voice=marketing` | `rewrite_voice` |
| `voice=context_leak` | `rewrite_voice` |
| `voice=repeats_control` | `remove_copy` |
| `container=card_inception` | `flatten` |
| `container=redundant_frame` | `flatten` |
| anything `unclear` | `defer` — record it, ask again when the envelope is richer |

Dispositions are not severities. `keep` and `defer` produce no finding; `demote`,
`settle`, `rewrite_voice`, `remove_copy`, and `flatten` produce one finding per site,
with the envelope attached. `review` produces a finding the run summary counts
separately, because its answer is a policy decision that lives outside this file.

## The ledger and the ratchet

Judged answers are the expensive part, so they are recorded, not recomputed.

- **The ledger** is append-only, keyed by `sha256(file + "\0" + text + "\0" + classes)`
  plus the site's ordinal among identical keys in the file. A re-run answers no
  question whose key is present. The key includes the evidence that a model actually
  used, so an edit to the text or the classes invalidates the old answer while a
  reflow does not.
- **The ratchet** is the set of `keep`/`defer` answers committed with the change. A
  finding that appears without a ledger entry is a build failure, not a new
  observation: the site was never judged, so it cannot be reported.
- **The census** (`joggle check --format json`) is the count of sites by disposition.
  A quiet run is only clean if the census shows it looked. `joggle calibrate` samples
  the questions so a drifted criterion is visible before it silences a real finding.

The extractor never writes a ledger. It emits sites in a stable order — file, then
line — so the judged pass can match keys across runs and a diff of the ledger shows
only genuinely re-judged sites.
