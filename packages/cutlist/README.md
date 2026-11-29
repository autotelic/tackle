# @autotelic/cutlist

**The vocabulary.** A deterministic generator: it crawls a UI codebase and emits one
model — the parts inventory — then renders that model several ways. No LLM. Same tree
in, same bytes out.

A cutlist is the carpenter's enumerated parts _with their dimensions_, produced before
you assemble. The metaphor holds where it matters: a cutlist is **derived from the
project**, and it is generated from the tree rather than hand-maintained.

## What it reads

Only what `cutlist.config.json` declares — never shakti's paths hardcoded:

- the source tree under `roots` (parsed with the same `oxc-parser` pass joggle uses);
- the import graph (who imports whom, resolved through the configured `alias`);
- the token source (`tokens.from` + optional `tokens.vars`) and, when
  `tokens.palette` names it, the palette guardrail whose `BRAND_FAMILIES` and
  `FAMILY_SUGGESTION` declarations generate the policy section of `tokens.md` (read as
  source, not executed);
- the hook barrel (`hooks.barrel`) — declared in the config schema, but the hook list is
  discovered from the tree; the barrel is not read yet.

## The pipeline

| Pass          | What it does                                                                                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 · Parse     | every module → exports, imports (with bindings), rendered tags (with lines), called hooks, declared props                                                                    |
| 2 · Use-graph | for each module, the modules that import it; the same resolver turns its tags into render edges                                                                              |
| 3 · Owners    | an importer's owner is the **first route segment** (`projects_.$id.sponsors` → `projects`), or `shared` under a shared root; `transitive` follows the importers of importers |
| 4 · Tier      | primitive root → primitive; ≥2 route owners → shared; 1 → local; no route owners under a shared root → shared; otherwise local. Zero owners is an orphan, counted separately |
| 5 · Signature | the **behavioral skeleton**, not props ∪ tags                                                                                                                                |
| 6 · Tokens    | closed sets: colors, type, shape, spacing                                                                                                                                    |
| 7 · Emit      | one model, rendered N ways                                                                                                                                                   |

## One model, several renderings

Because every rendering derives from one computed model, they cannot drift from each
other. The load-bearing output is the **lint manifest** — `plumb-ui.config.json` — which
must match the shape `plumb/src/ui/manifest.ts` parses, so lint stays a _lookup_ rather
than a second analysis. `plumb-ui` fails open on a malformed manifest (all rules go
silent), which is why `cutlist build --check` exists: a stale catalog must be loud.

The menu is the one **mixed** record: `menu.json` joins the derived composition with
authoritative intent from `tools/ui-intent/<name>.json` (configurable; outside the generated
tree), so regenerating the menu can never overwrite a sentence a person wrote; `MENU.md` is
its cheap text view. Each catalog part also carries a path-derived `id`, and the join prefers
it over the colliding `name`. `diagrams/` renders the same model as a graph — the composition
of each part, the inverse hook view, and ownership — as Mermaid source beside the SVG `pele`
drew from it, drawn at the largest scope that reads and indexed by a generated table, so the
shape a list flattens is visible. It is **opt-in** (`output.diagrams`): on a real app the
projection was 8 MB of a 13 MB artifact for 429 panels, so a repo asks for it rather than
receiving it. `pele` is a rendering dependency, not a seam: nothing else in the workspace
reads it, and it never touches the model.

## What a part carries

A part is a module, not "a component": roles are read from declarations (`createContext`,
`.Provider`, a `use*` export), so hooks, providers, contexts, barrels, and routes sit in the
same model as components. A default-exported component is a component even when the binding
is declared first and exported later. Routes are entries (`routes/foo.tsx`,
`routes/foo/route.tsx`) while a component under `routes/foo/components/` is owned by that
route but is not one. Each part also carries the public `exports` (including `default`), how
many modules `usedBy` it, its `feature` directory, and a `kind`. Features themselves are a
**query** over those facts — a context plus a provider or barrel — not a classifier with its
own schema. The menu reports the consequences: `sharedReach`/`localOnly` adoption, duplicate
clusters with a canonical survivor, orphans, and authored parts still imported after
retirement.

## Multiple roots

Tiers, routes, and aliases are written once and matched inside each configured source root.
That is what lets one catalog cover a monorepo: `apps/auth/ui/app` and `apps/shop/ui/app` both
have a `components/ui`, a `routes/`, and a `~/*` alias. An alias target is an array because a
`paths` entry is an array; the graph tries each target and prefers the one in the importer's
own root. `ownership.entries` declares the entry points nothing imports by design
(`entry.client.tsx`, `root.tsx`), so they read as routes rather than orphans.

## Renderers

The same parse pass reads JSX, FoldKit's explicit builder, and Effect UI's fluent one. In a
FoldKit view, `h.div(...)` is a host element and a local function that receives the builder —
`card(h, ...)` or `factoryView(model, h)` — is a render edge and a `view:` fact in the
signature. A view is therefore a component even though it has no JSX, and a FoldKit app is not
read as a directory of empty modules. Attribute builders such as `h.Class` are not elements.

Effect UI keeps the same two facts and spells them its own way. Its builder is fluent, so
`h.div.class("card").children(...)` puts the element at the head of a member chain rather than
in a call — the crawler reads the member, which is the only reason a whole Effect UI view is not
an empty module. A component is a value: `Html.component({ name: "Counter", ... }).make({ ... })`
is the definition, so the component's name is the one written in it (`BoardView` in a file called
`main.ts`), and a child is rendered by handing it the builder — `Collapsible(h, ...)` by value,
`NoteActivity.render(h, ...)` by service. Host elements stay out of the signature: an Effect UI
app is full of `h.div`, and only the child components distinguish one view from another.

## The signature is the whole point

The proposal this project comes from claimed `Combobox`/`ComboBoxV2` would surface via
`props ∪ tags` at Jaccard ≥ 0.8. Measured against the real files, props overlap is
~0.18 and tags ~0.43 — the metric does not reproduce its own headline example. **Props
are surface area; they are the wrong signature.** Two components that wrap the same
headless primitive and render the same skeleton are the same concept however their
props differ. So cutlist scores the skeleton: wrapped primitive + rendered
sub-components + called hooks. The frame is removed before scoring: host tags are not
composition, and React's own hooks (`useState`, `useEffect`, `useRef`, …) are not a
domain signal. The join compares the remaining composition at Jaccard ≥ 0.7, which is
what stops a generic-hook pair from scoring a perfect 1.0.

## Patterns and recipes

`PATTERNS.md` and `patterns.json` are the pattern language view. A pattern has a context
(tier, owners, feature), forces (adoption, variants, lifecycle), a solution (exports and
composition), and relations to the parts it uses and the variants around it. The stable
shape is ranked by a transparent five-factor score — tier 0.35, adoption 0.30, ownership
0.15, variant status 0.10, documentation 0.10 — and every pattern carries its factors.
`signals` names where the vocabulary is under pressure — unreached parts, variant families,
and retired parts still imported. Cutlist does not compress; the signal is for Plumb, Joggle,
or a person.

`RECIPES.md` and `recipes.json` turn the load-bearing patterns into a next turn: the import
line, a minimal shape with the declared props, the feature's blocks and hook, and a note on
where the call site may spell the binding differently. They are skeletons, not generated
applications.

When `patterns.composition` is declared, `RECIPES.md` opens with the shared shape: the
composed-component file tree, the `valueKeys` object, the hook and dot-notation export, and
`exemplar` / `memoization` from the config (`manual` keeps `useCallback`/`useMemo`;
`compiler` trusts the React Compiler). Atom requirements belong to the doctrine's layer
record (`requires`, `htmlAllowed`) so the guide can render a consumer's own policy instead
of hardcoding one.

Both are agents' first stop. `jig menu` reads the same artifact without importing cutlist:
`jig menu` shows the stable shape and the files; `jig menu dialog` finds the import and
shape for a concept. The pi extension exposes it as `jig_menu`, and the OpenCode plugin as
`jig.menu`.

## The render graph

Each part carries `renders`: the parts its own JSX names, resolved through its own import
bindings, with the line of first use. That is the fact `tags` could not carry — a bag of
names cannot say whether `<Card>` means `./ui/card.tsx` or a different app's `Card` — and it
turns "what does this screen render?" from a grep into a query.

One direction is stored. The page view and the mount view are both projections of the same
edges, so neither can drift:

```sh
cutlist ask --page 'projects_.$id._index'   # direct parts, then what is reached through them
cutlist ask --part Button                   # direct renderers, then the routes that mount it
cutlist ask --similar TablePanel            # name and skeleton evidence, ranked
cutlist ask --file mockups/_shared/proposals.tsx   # a sketch that is not in the catalog
```

`ask` reads the committed artifact, not the tree: the answer is the answer every consumer
sees, and `build --check` is what keeps that artifact honest. The queries are pure functions
in `protocol`, so `jig menu --page …` answers identically without importing cutlist.
[`docs/render-graph.md`](docs/render-graph.md) records the shape, the measurements, and
what was deliberately left out.

## Commands

```sh
cutlist build            # crawl, render every output, write them
cutlist build --check    # fail if any committed rendering is stale (like prettier --check)
cutlist build --timing   # print the crawl, render, and write (or compare) durations
cutlist ask --page …     # what a page renders, direct and through its children
cutlist ask --part …     # where a part appears on screen
cutlist ask --similar …  # what already exists like this, by name and skeleton
cutlist ask --file …     # compare a sketch per declaration, before it is committed
cutlist palette --file … # import a palette as a v4 @theme block (stdout or --out)
```

`build` and `--check` iterate one table (`src/outputs.ts`), so a file cannot be written and
left unchecked. That matters most for `plumb-ui.config.json`: `plumb-ui` fails **open** on a
stale manifest, so a gate that skipped it would disable the tier rules while still printing
"up to date". The artifact is committed and collapsed in review — [docs/artifact.md](docs/artifact.md#storage-and-cost)
records why, and the cost measured on a real app.

## The artifact (design note)

The model is the truth; the artifact is the model made navigable. [docs/artifact.md](docs/artifact.md)
records the shape it should grow into — one record per part, a stable id, a faceted index,
a composition graph, and separate agent and human renderings — and separates what ships
today from what is proposed. It is a decision record, not a commitment.

[docs/compression.md](docs/compression.md) records how the vocabulary grows and is
collected: a walk allocates freely, the change set is the trigger, duplicates are garbage,
and `joggle` is the marking phase. The menu is a memory of the vocabulary.

## Where it meets the others

`cutlist` **produces** the catalog, the menu, and the lint manifest. `plumb-ui` reads the
manifest now: `no-deprecated-parts` turns an authored `status: deprecated` plus `useInstead`
into a finding at the import that has not migrated, and fails open when the manifest is
missing or malformed. `joggle` consumes the duplicate candidates deterministically emitted
here and decides whether two candidates are one concept; `jig` runs cutlist's staleness gate
and the other engines through one report. The seam stays the format: neither consumer
imports `cutlist`, and `decodeCatalog` is what a reader uses when it wants the raw model.
