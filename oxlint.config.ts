import {
  plumbEffectRecommendedRules,
  plumbEffectRulesByMetaType,
  plumbRulesByMetaType,
} from "@autotelic/plumb/configs"
import { recommended } from "@effect/tsgo/oxlint-presets"

/*
 * The workspace's own lint config — where plumb runs on the code that ships plumb.
 *
 * plumb lands here (MIGRATION.md item 6, FOREMAN.md §11 Phase A): `jsPlugins` gains the
 * `plumb` and `plumb-effect` plugins and `rules` spreads their recommended sets, so `jig`'s
 * `plumb` engine runs real rules instead of bare oxlint wearing plumb's name.
 *
 * The rules are the recommended sets at `error` (FOREMAN §5, rung 4). They began at `warn`
 * with every finding frozen in `.jig-baseline.json` by identity; Phase B drove that baseline
 * from 149 identities to empty, then flipped the rules. The file-scoped `overrides` below are
 * the places where the code and the rules disagree, each with the reason written down — they
 * are where the last findings went, and their length is the metric to watch, not hide.
 *
 * `plumb-react` is absent on purpose: nothing here renders.
 *
 * `plumb-effect/require-schema-type-derivation` used to be off here and in
 * `packages/joggle/oxlint.config.ts` for two defects that are now fixed: its `createOnce`
 * visitor kept the schema map across files (so `b.ts` was reported against a schema in
 * `a.ts`, at line 1, and the same tree answered 33/39/40 findings run to run), and it never
 * read the `extends` clause, so `interface X extends Schema.Type<typeof XSchema>` — the fix
 * it asks for — was reported as hand-rolled. The rule is per-file now, and both scopes
 * measure zero findings over repeat runs, so it runs with the rest of the set.
 *
 * The `ignorePatterns` mirror the flags `pnpm lint` and `jig`'s plumb engine pass on the
 * command line. They are documentation here; the command line is what actually works —
 * oxlint builds a directory's nested config before it applies any ignore.
 */

/** Every `plumb-effect` rule at `off` — for code that is not an Effect application. */
const effectOff: Record<string, "off"> = Object.fromEntries(
  Object.keys(plumbEffectRecommendedRules).map((rule) => [rule, "off"]),
)

/*
 * The Effect language service's own rulebook, enabled alongside plumb.
 *
 * `@effect/tsgo` ships type-aware Oxlint rules derived from the LSP diagnostics. They are the
 * second Effect rulebook: plumb asks whether one file is well formed; these ask whether the
 * Effect code is idiomatic.
 *
 * We adopt the tool's own `recommended` preset — 87 rules, 13 at `error` and 74 at `warn` —
 * rather than the union of its `correctness`, `antipattern`, `effectNative`, and `style`
 * categories. The union is 129 rules, and the 42 the vendor left out of `recommended` are the
 * noisy ones (`prefer-effect-array`, `prefer-effect-string`, `missing-pipeable-signature`,
 * `async-function`, `node-builtin-import`, …). Enabling the union and then silencing its
 * noisiest members would be us overruling the tool's own recommendation; using the
 * recommendation is the point.
 *
 * The rules are type-aware, so this config declares `options.typeAware` and the `effecttsgo`
 * plugin; the oxlint binary must be patched by `effect-tsgo patch --oxlint` (the root
 * `prepare` script does it) or the rules silently do not exist.
 */
const EFFECT_TSGO = recommended.rules ?? {}

/*
 * The boundary carve-out — `combine`, not a suppression.
 *
 * `protocol`, `cutlist`, and `jig-cli` are seam code: they decode raw JSON and raw AST into
 * typed values. The rules below all say "do not widen, do not assert, return Option, parse
 * at the edge" — and at a decode boundary that is exactly the job. `packages/joggle` made
 * this same decision for its own crossers, with the reasoning written beside it: "the decode
 * bridge: raw AST nodes and raw plugin modules in, typed values out ... they own the crossing
 * between raw AST/config payloads and typed rule logic". `plumb`'s own config carves out its
 * bridge module with the same sentence. This is that decision, applied to the code it also
 * describes, rather than re-argued per file.
 *
 * The files are listed rather than globbed so the carve-out cannot grow silently: adding a
 * boundary module is a visible line in this list. §5's rule holds — a growing exception list
 * is a finding about the vocabulary, not the code — so the list's length is itself the
 * metric to watch.
 */
const BOUNDARY_FILES = [
  "packages/protocol/src/decode.ts",
  "packages/protocol/src/json.ts",
  "packages/protocol/src/config.ts",
  "packages/protocol/src/compat.ts",
  "packages/protocol/src/catalog.ts",
  "packages/protocol/src/lexicon.ts",
  "packages/protocol/src/fixture-support.ts",
  "packages/protocol/src/report.ts",
  "packages/protocol/src/doc.ts",
  "packages/protocol/src/intent.ts",
  "packages/protocol/src/patterns.ts",
  "packages/protocol/src/recipes.ts",
  "packages/protocol/src/baseline.ts",
  "packages/protocol/src/doctrine.ts",
  "packages/cutlist/src/crawl.ts",
  // The palette policy reader parses the guardrail's own source: raw AST in, a typed
  // policy out. A missing declaration is a named problem, not a value.
  "packages/cutlist/src/palette-policy.ts",
  "packages/jig-cli/src/engines.ts",
  "packages/jig-cli/src/init.ts",
  "packages/jig-cli/src/menu.ts",
  "packages/jig-cli/src/menu.test.ts",
  "packages/jig-cli/src/opencode.ts",
  "packages/jig-cli/extensions/jig.ts",
  // The conformance tests hold raw fixture bytes against a schema: the same crossing, in a
  // test. The cast is the test's subject.
  "packages/protocol/src/conformance.test.ts",
  "packages/protocol/src/doctrine.test.ts",
  "packages/protocol/src/compat.test.ts",
  "packages/protocol/src/projections.test.ts",
  // The host's half of the same conformance: it reads the spec's fixture bytes and compares
  // its own projection to them. Same crossing, same reason.
  "packages/jig-cli/src/projections.test.ts",
  // `init` reads a repository it did not write: package manifests, tsconfigs, an oxfmt config,
  // a joggle config, an existing `.gitattributes`. Every parse is a boundary crossing, and the
  // defensive readers answer "not there" rather than throwing.
  "packages/jig-cli/src/init.ts",
  "packages/jig-cli/src/init.test.ts",
  // The baseline ledger is a committed document read from disk; the test writes entries by hand.
  "packages/jig-cli/src/baseline.test.ts",
  // The other host's half, for the agent surfaces: it loads the pi extension by computed
  // specifier (the package deliberately does not typecheck it) and fakes both hosts down to
  // the three domains each touches. Asserting the runtime contract is the test's subject.
  "packages/jig-cli/src/surfaces.test.ts",
  // Two more crossings the list missed. `protocol/mailbox.ts` decodes the receipt, lease and
  // envelope payloads another process wrote — the wire shape, not a copy of it — and
  // `board/atlas.ts` decodes package manifests and READMEs it read off disk. Both answer
  // absence rather than throwing, and neither owns the bytes it parses.
  "packages/protocol/src/mailbox.ts",
  "packages/board/src/atlas.ts",
]

const BOUNDARY_RULES = {
  "plumb/no-unknown-parameters": "off",
  "plumb/no-unknown-returns": "off",
  "plumb/no-runtime-typeof": "off",
  "plumb/no-reinterpret-cast": "off",
  "plumb/no-unsafe-dictionary-type": "off",
  "plumb/require-safety-comment-for-type-assertion": "off",
  "plumb-effect/guarded-op-must-return-option": "off",
  // A parse failure at a boundary is the ordinary case, and these are synchronous parsers
  // with no Effect context to route the failure through. The `Effect.try` remedy needs an
  // effect; a pure function has none.
  "plumb-effect/no-try-catch": "off",
} as const

/*
 * `no-conditional-empty-object-spread` — the same disagreement `joggle` recorded.
 *
 * Under `exactOptionalPropertyTypes` an ABSENT key and a key present-and-`undefined` are
 * different shapes, and `...(x === undefined ? {} : { x })` is how the absent one is built.
 * The rule's alternatives set the key to `undefined`, which is the other shape. The sites are
 * config merges, report builders, and projection helpers; the answer is the same at every one.
 */
const CONDITIONAL_SPREAD_FILES = [
  "packages/protocol/src/config.ts",
  "packages/protocol/src/report.ts",
  "packages/protocol/src/catalog.ts",
  "packages/protocol/src/doc.ts",
  "packages/protocol/src/intent.ts",
  "packages/protocol/src/patterns.ts",
  "packages/protocol/src/recipes.ts",
  "packages/protocol/src/doctrine.ts",
  "packages/protocol/src/doctrine.test.ts",
  "packages/cutlist/src/catalog.ts",
  "packages/cutlist/src/crawl.ts",
  "packages/cutlist/src/features.ts",
  "packages/cutlist/src/patterns.ts",
  "packages/cutlist/src/render/recipes.ts",
  "packages/jig-cli/src/menu.ts",
  "packages/protocol/src/graph.ts",
  "packages/protocol/src/graph.test.ts",
  "packages/protocol/src/projections.test.ts",
  "packages/jig-cli/src/projections.test.ts",
  "packages/jig-cli/src/engines.ts",
  "packages/jig-cli/src/opencode.ts",
  "packages/jig-cli/src/exec.ts",
  "packages/jig-cli/extensions/jig.ts",
]

/**
 * Pure scanners, not effectful operations.
 *
 * `dotExportOf` and `barrelNameOf` look for a shape in a list and answer `undefined`
 * when it is not there. They are synchronous probes inside a reducer; wrapping each in
 * `Option` would allocate on every declaration to express a sentinel the caller reads
 * once. No operation is being guarded, so the Option contract has nothing to protect.
 */
const PURE_LOOKUP_FILES = [
  "packages/cutlist/src/roles.ts",
  "packages/cutlist/src/paths.ts",
  "packages/cutlist/src/patterns.ts",
  "packages/cutlist/src/render/recipes.ts",
  // The graph queries answer the same absent case: a part or page the catalog does not hold.
  // `partsOfPage` is a pure read whose miss is the ordinary answer the menu prints, so an
  // `Option` would move the same branch to every caller without adding a distinction.
  "packages/protocol/src/graph.ts",
  // Reading a README's first paragraph and a package manifest are the same miss: a package
  // with no prose renders its manifest description instead. No operation is guarded.
  "packages/board/src/atlas.ts",
]

/**
 * Rooted option bags, not parallel derivations.
 *
 * `roots` is where the source tree lives; `primitiveRoots`, `sharedRoots`, and `localRoots`
 * are categories INSIDE that tree. They are not two spellings of one collection, and the
 * category lists change independently of the roots. The rule sees adjacent arrays and guesses
 * a redundant field; here the guess is wrong.
 */
const ROOTED_OPTION_FILES = ["packages/cutlist/src/tier.ts", "packages/cutlist/src/owners.ts"]

/**
 * Text renderers, not query builders.
 *
 * `recipes.ts` and `menu.ts` build Markdown and import lines with template interpolation. The
 * rule reads `${...}` as SQL; here the interpolation IS the output, and every value is a
 * catalog field or a validated identifier, not a query fragment.
 */
const TEXT_RENDERER_FILES = [
  "packages/cutlist/src/render/patterns.ts",
  "packages/cutlist/src/render/recipes.ts",
  "packages/jig-cli/src/menu.ts",
  // The cookbook and onboarding templates: the interpolation is the sentence a person reads,
  // assembled from what `inspect` found. No query is built here.
  "packages/jig-cli/src/init.ts",
]

export default {
  ignorePatterns: [
    "node_modules",
    "examples/**",
    "packages/plumb/**",
    "packages/joggle/**",
    // The pi extension is a host surface: pi loads it and strips its types itself, so it is
    // outside every package's compiler program and is not part of the library the rules judge.
    // The foreman is the ratchet's engine, not a specimen: a dependency-free Node program
    // (node:sqlite + node:child_process) that is deliberately not an Effect app, so most of
    // the rulebook's reasons do not apply to it. It is held to the rules in a later round;
    // scoping it here keeps the seam packages' carve-out from growing to cover tooling.
    "tools/**",
  ],
  plugins: ["eslint", "oxc", "typescript", "unicorn", "jsdoc", "node", "effecttsgo"],
  // The Effect language service's rules need types; the patched oxlint answers them.
  options: { typeAware: true },
  settings: { jsdoc: { mode: "typescript" } },
  jsPlugins: [
    { name: "plumb", specifier: "@autotelic/plumb" },
    { name: "plumb-effect", specifier: "@autotelic/plumb/effect" },
  ],
  rules: {
    ...plumbRulesByMetaType,
    ...plumbEffectRulesByMetaType,
    ...EFFECT_TSGO,
    // A direct conflict between our own rule and the ecosystem's. plumb wants an optional
    // parameter spelled `T | undefined` so the absence is explicit at every call site;
    // `typescript/no-useless-default-assignment` wants `?`, because `= undefined` is
    // redundant and `?` is the idiom. There is no shape that satisfies both. Effect's own
    // APIs use `?`, and the ecosystem rule is the one with the wider convention, so `?`
    // wins here and plumb's rule stands down. This is a plumb bug to revisit, not a call-site
    // problem: the rule should either yield to `?` or be scoped to public API surfaces.
    "plumb/no-optional-function-parameters": "off",
    // The one rule in the vendor's `recommended` that this repository cannot satisfy:
    // Effect 4.0.5 still labels the AI, CLI, process, FileSystem, and Path modules the
    // workspace is built on `@stability unstable`, so every file that touches them carries
    // the notice. The fact is accepted, not a defect; the rule stays available to a consumer
    // who wants the inventory. Recorded here rather than repeated 132 times in a baseline.
    "effecttsgo/unstable-api-usage": "off",
  },
  overrides: [
    { files: BOUNDARY_FILES, rules: BOUNDARY_RULES },
    {
      files: CONDITIONAL_SPREAD_FILES,
      rules: { "plumb/no-conditional-empty-object-spread": "off" },
    },
    {
      // `htmlAllowed` and `stateAllowed` are two independent permissions on one layer, not
      // the two arms of one state: a route may allow HTML, state, both, or neither. A named
      // union would need all four combinations and would still carry the same two facts; the
      // schema and decoder keep the pair explicit instead.
      files: ["packages/protocol/src/doctrine.ts"],
      rules: { "plumb/no-boolean-field-signals": "off" },
    },
    {
      files: PURE_LOOKUP_FILES,
      rules: { "plumb-effect/guarded-op-must-return-option": "off" },
    },
    {
      files: ROOTED_OPTION_FILES,
      rules: { "plumb/no-redundant-derived-field": "off" },
    },
    {
      files: TEXT_RENDERER_FILES,
      rules: { "plumb/no-sql-string-interpolation": "off" },
    },
    {
      // The mailbox log reports the offending line as a sentence; the rule reads the template
      // as a query. There is no SQL in this file, only an error message.
      files: ["packages/room/src/Mailbox/log.ts"],
      rules: { "plumb/no-sql-string-interpolation": "off" },
    },
    {
      // A receipt's state is Rat King's wire string, not a local dispatch tag. The envelope
      // predicate takes unknown because it is the boundary parser, and returns a Schema.is
      // refinement rather than a cast.
      files: ["packages/protocol/src/mailbox.ts"],
      rules: {
        "plumb-effect/prefer-tagged-enum": "off",
        "plumb/no-unknown-parameters": "off",
      },
    },
    {
      // did:web is a plain JSON read any browser can do; Effect HttpClient would force a
      // platform service into a module the server and the tests both use directly.
      files: ["packages/board/src/mailbox/did.ts", "packages/board/src/mailbox/cli.ts"],
      rules: { "plumb-effect/no-direct-fetch": "off" },
    },
    {
      // The host lookup is a pure two-map read used by sync tests; making it an Effect would
      // put a runtime between a fixture and the record it resolves.
      files: ["packages/board/src/mailbox/records.ts"],
      rules: { "plumb-effect/guarded-op-must-return-effect": "off" },
    },
    {
      // Schema.is is the discriminant here: the union is Backfill | Turn, and the predicate is
      // the schema's own refinement, not an ad-hoc field check.
      files: ["packages/room/src/Mailbox/log.ts"],
      rules: { "plumb-effect/no-manual-field-guards": "off" },
    },
    {
      // senderInBody is a pure Option extraction from a regex, not an effectful guarded
      // operation; the Option is the contract, not a missing Effect.
      files: ["packages/room/src/Mailbox/log.ts"],
      rules: { "plumb-effect/guarded-op-must-return-effect": "off" },
    },
    {
      // The one-supervisor-per-shop guard is a process-level registry. It is deliberately
      // module-scoped and never exported; the rule reads any module mutation as exported state.
      files: ["packages/board/src/Supervisor.ts"],
      rules: { "plumb/no-exported-mutable-state": "off" },
    },
    {
      // Fleet is the outbound network boundary: it pulls untrusted presence JSON from tailnet
      // peers, records per-host prose for the operator, and takes its fetcher as a parameter
      // so the merge can be tested without HTTP. A typed service graph here would be a second
      // HTTP client beside the one the CLI already owns.
      files: ["packages/board/src/fleet.ts"],
      rules: {
        "plumb/no-boolean-field-signals": "off",
        "plumb/no-unknown-returns": "off",
        "plumb/no-unknown-parameters": "off",
        "plumb/no-builtin-throws": "off",
        "plumb/no-nondeterministic-core": "off",
        "plumb-effect/no-direct-fetch": "off",
        "plumb-effect/no-try-catch": "off",
        "plumb-effect/guarded-op-must-return-option": "off",
        "plumb-effect/no-raw-error-forwarding": "off",
      },
    },
    {
      // Foldkit's runtime names these exports; the browser fetch is the UI boundary, and
      // `typeof window === "undefined"` is not a representation check on domain data: it is
      // the client entry's only way to ask whether there is a browser at all. The guard IS
      // the boundary, so there is no upstream parser to move it to.
      files: ["packages/board/view/src/main.ts"],
      rules: {
        "plumb/no-generic-export-names": "off",
        "plumb-effect/no-direct-fetch": "off",
        "plumb/no-runtime-typeof": "off",
        "unicorn/no-useless-spread": "off",
      },
    },
    {
      // The watch tests load trusted local fixtures; the fixture shape is the assertion, and
      // decoding a hand-written table through a second schema would test the schema instead.
      files: ["packages/board/test/watch.test.ts"],
      rules: {
        "plumb/no-reinterpret-cast": "off",
        "plumb/require-safety-comment-for-type-assertion": "off",
      },
    },
    {
      // The CLIs are the process boundary: they mint the instant and pass it into the store.
      files: [
        "packages/room/src/cli.ts",
        "packages/room/src/supervise.ts",
        "packages/board/src/cli.ts",
        "packages/board/src/factory/cli.ts",
        "packages/board/src/factory/daemon.ts",
        "packages/board/src/mailbox/service.ts",
        "packages/board/src/mailbox/cli.ts",
      ],
      rules: { "plumb/no-nondeterministic-core": "off" },
    },
    {
      // The jig CLI is the process boundary: it mints the ship instant and stamps the pin file.
      files: ["packages/jig-cli/src/cli.ts"],
      rules: { "plumb/no-nondeterministic-core": "off" },
    },
    {
      // derivePin is a pure lockfile projection: Option says 'not resolved'; there is no effect
      // and no runtime to return.
      files: ["packages/jig-cli/src/pin.ts"],
      rules: { "plumb-effect/guarded-op-must-return-effect": "off" },
    },
    {
      // Room stories and the supervisor suite are ordered scenarios (given/when/then, crash then
      // restart), not claims over arbitrary input; a property suite would test something else.
      files: [
        "packages/board/test/supervisor.test.ts",
        "packages/room/test/worktree.test.ts",
        "packages/room/test/Move.story.test.ts",
        "packages/room/test/Room.story.test.ts",
        "packages/room/test/cli.test.ts",
        "packages/board/test/cli.test.ts",
      ],
      rules: { "plumb/prefer-property-tests": "off" },
    },
    {
      // These suites are Rat King's published fixtures and protocol examples, not general
      // claims about arbitrary input; a property suite would be a different suite.
      files: [
        "packages/board/test/mailbox-cutover.test.ts",
        "packages/board/test/mailbox-envelope.test.ts",
        "packages/board/test/mailbox-federation.test.ts",
        "packages/board/test/mailbox-fixtures.test.ts",
        "packages/room/test/mailbox-render.test.ts",
        "packages/jig-cli/src/pin.test.ts",
        "packages/board/test/mailbox-rat-king.test.ts",
        // GitHub's own payload fixtures: the suite pins which event each published shape earns.
        "packages/board/test/github-review.test.ts",
      ],
      rules: { "plumb/prefer-property-tests": "off" },
    },
    {
      // The CLI is the process boundary: it mints the instant and passes it into the core.
      // No core byte depends on a clock.
      files: ["packages/room/src/Mailbox/cli.ts"],
      rules: { "plumb/no-nondeterministic-core": "off" },
    },
    {
      // Reasoning belongs where the decision is made. joggle recorded exactly this for its
      // own tree: plumb wants the note in JSDoc, but an inline comment sits beside the line
      // it explains, and moving it onto a signature forty lines above separates the two.
      //
      // The board view is a second source tree under `packages/board/view/src`, and its
      // renderer bodies are exactly this case: the note explains the cell it fills.
      files: [
        "packages/*/src/**",
        "packages/*/view/src/**",
        "packages/jig-cli/extensions/**",
        "scripts/**",
      ],
      rules: { "plumb/no-stray-inline-comments": "off" },
    },
    {
      // `shape` is the domain word in the vocabulary: a declaration's shape is its token
      // sequence with every identifier blanked. The rule reads "shape" as
      // structure-rather-than-ownership, which is meaningless here — the shape is of nothing
      // in particular, so there is no owner to name. joggle's reason, the same words.
      files: [
        "packages/protocol/src/catalog.ts",
        "packages/protocol/src/decode.ts",
        "packages/cutlist/src/tokens.ts",
        "packages/cutlist/src/render/tokens.ts",
        "packages/cutlist/src/render/tokens.test.ts",
      ],
      rules: { "plumb/no-shape-in-symbol-names": "off" },
    },
    {
      // A package's `index.ts` IS the aggregate surface: one name a consumer imports, and one
      // place to add the next export. A barrel hides ownership in an application; here the
      // aggregation is the point. joggle excepted its `plugin.ts` for the same reason.
      //
      // The board's `mailbox/` and `factory/` are that same surface one directory in: `factory`
      // is a dozen modules a consumer reads as one workstream vocabulary, and spelling the
      // names out by hand is the list that rots, not the barrel.
      files: ["packages/*/src/index.ts", "packages/*/src/*/index.ts"],
      rules: { "plumb/no-barrel-export-star": "off" },
    },
    {
      // `let` counters local to a module nothing exports — a script's pass/fail tallies, a
      // walk's accumulator. joggle's `workspace.ts` exception is the same shape.
      files: ["packages/*/scripts/**", "packages/cutlist/src/tokens.ts"],
      rules: { "plumb/no-exported-mutable-state": "off" },
    },
    {
      // Standalone Node scripts, not part of the Effect application. joggle states the
      // principle: plumb-effect is consumer-opt-in upstream because plumb itself is not an
      // Effect app, and these scripts are not either — they run under plain `node`.
      files: ["packages/*/scripts/**"],
      rules: effectOff,
    },
    {
      // Lookup tables indexed by a runtime string. joggle's reason, verbatim: the annotation
      // is what gives them an index signature, and `satisfies` would keep the literal's keys
      // and then reject the dynamic lookup the table exists for. The widening is the type.
      files: [
        "packages/jig-cli/src/engines.ts",
        "packages/protocol/src/lexicon.ts",
        "packages/protocol/src/fixture-support.ts",
        "packages/protocol/src/report.ts",
      ],
      rules: { "plumb/no-known-value-widening": "off" },
    },
    {
      // `protocol` is the zero-dependency leaf: it cannot import Effect's `Predicate`, so the
      // rule's remedy is inexpressible here. Recorded as a vocabulary gap, not a suppression.
      files: ["packages/protocol/src/fixture-support.ts", "packages/protocol/src/lexicon.ts"],
      rules: { "plumb-effect/prefer-effect-predicate-over-boolean-function": "off" },
    },
    {
      // Module-scope lookups whose absence is the ordinary answer: a specifier that does not
      // resolve, a component with no owner. joggle's words: "absence is the ordinary answer
      // ... and each miss is already recorded as a fact". Wrapping each hop in Option would
      // move the same branch to every call site without adding a distinction the domain has.
      files: ["packages/cutlist/src/owners.ts"],
      rules: { "plumb-effect/guarded-op-must-return-option": "off" },
    },
    {
      // `Date.now()` measures a wall-clock duration for the report's `durationMs`. It is not
      // part of a finding's identity, of the baseline, or of any canonical byte, so it cannot
      // make the ratchet non-reproducible — which is the harm the rule exists to prevent.
      files: [
        "packages/jig-cli/src/engines.ts",
        "packages/jig-cli/src/run.ts",
        "packages/cutlist/src/cli.ts",
        // The progress beat's elapsed clock: it measures a run and prints to stderr. It is not
        // part of a finding's identity, the baseline, or any canonical byte.
        "packages/joggle/src/decision.ts",
      ],
      rules: { "plumb/no-nondeterministic-core": "off" },
    },
    {
      // `mergeArchitecture` carries through a config it did not write: the return type states
      // the four keys `init` owns, and the rest of the document keeps the adopter's shape. That
      // is the reader's contract, not a widened literal.
      files: ["packages/jig-cli/src/init.ts"],
      rules: { "plumb/no-known-value-widening": "off" },
    },
    {
      // `shared` and `unshared` are two readings of one comparison, not two spellings of one
      // collection: what the candidates have in common is the evidence FOR a match, and what the
      // subject has that they lack is the evidence AGAINST. A consumer prints either, so storing
      // one and deriving the other at every call site would make the caller re-do the set work.
      files: ["packages/protocol/src/graph.ts"],
      rules: { "plumb/no-redundant-derived-field": "off" },
    },
    {
      // The protocol leaf cannot import Effect's `Predicate`, so the rule's remedy is
      // inexpressible here. The same gap `fixture-support.ts` and `lexicon.ts` record.
      files: ["packages/protocol/src/graph.ts"],
      rules: { "plumb-effect/prefer-effect-predicate-over-boolean-function": "off" },
    },
  ],
}
