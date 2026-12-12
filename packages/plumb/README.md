# plumb

Opinionated [Oxlint](https://oxc.rs) rules that keep TypeScript *true*: a plumb line for your codebase. The plugins also run under ESLint (see [Using Plumb with ESLint](#using-plumb-with-eslint)).

## Plugins

- **`plumb`**: generic rules that reject low-evidence and low-signal implementation patterns (61 rules).
- **`plumb-effect`**: opt-in rules for Effect service and Layer architecture (27 rules). Enable only in repos that depend on `effect`.
- **`plumb-react`**: opt-in React composition rules (4 rules). Enable only in React repos.
- **`plumb-ui`**: opt-in UI rules (3 rules). `no-deprecated-parts` and `no-off-token-color` read cutlist's generated manifest: the first reports an import of a part whose authored intent marks it `deprecated`, naming the recorded replacement, and the second reports a color that is not one of the manifest's declared token colors — an off-palette class (`text-red-500`), a hard-coded value (`bg-[#334e68]`), an undeclared variable, an SVG paint literal, or an inline style color. Both fail open when the manifest is missing or malformed; `cutlist build --check` is the gate that keeps it current. `no-slop-copy` needs no manifest: it reports performative marketing phrases in user-facing strings.
- **`plumb/configs`**: shared rule sets (`plumbRecommendedRules`, `plumbEffectRecommendedRules`, `plumbReactRecommendedRules`) that enable every rule in a plugin at `error`, for either linter.
- **`plumb/testing`**: RuleTester lifecycle adapter (`testableRule`, `wireRuleTester`, `createTester`) so `createOnce` rules with `before`/`after` hooks test correctly under the ESLint-compatible `create` path.

### Flat-route nesting (`plumb/route-nested-requires-outlet`)

Remix flat routes derive a route id from a module's path under `routes/`; a child mounts only when its nearest parent route module renders `<Outlet/>`. The rule resolves the parent the way `@remix-run/dev` does — longest route-id prefix on a `.` boundary, with pathless layouts and trailing underscores carried in the id — reads the parent's source from disk, and reports the child when no `Outlet` identifier appears in that source. The routes directory defaults to the `app/routes` path inside the linted filename; set the rule's `routes` option when the tree lives elsewhere or is named differently.

The root route and a parent that delegates its layout to an imported component are out of scope, and an unreadable parent is silence rather than a finding. The rule is inert in repositories without an `app/routes` tree.

`plumb/modal-route-renders-dialog` judges one file's own render: a route whose id ends in `.modal` must render a configured dialog component. It is inert until `dialogs` is set, follows named-import aliases, and reads `createElement(dialog)` beside JSX; a dialog reached through a wrapper component is invisible and stays silent. The parent Outlet condition stays in `route-nested-requires-outlet`:

```ts
"plumb/modal-route-renders-dialog": [
  "error",
  { "dialogs": ["ShaktiDialog", "ModalForm.Dialog", "Dialog"] },
]
```

### Import boundaries (`plumb/import-boundary`)

A module's internals are private by convention only unless something says so. `import-boundary` declares the modules and named bindings that the rest of a repository must reach through an owning module, and the paths allowed to import them directly. A file outside `allowed` is reported when it imports or re-exports a declared `module` — including a subpath — or imports a declared `binding` from anywhere:

```ts
"plumb/import-boundary": [
  "error",
  {
    "modules": ["@acme/db/internal"],
    "bindings": ["rawQuery"],
    "allowed": ["src/db"],
  },
]
```

`allowed` entries are exact files or directory prefixes, absolute or repository-relative; slashes are normalised, so a Windows filename and a `./`-prefixed entry compare the same. The rule is inert when `modules` and `bindings` are both empty, and a finding is reported once per file, module and imported name even when several import forms match.

## Consuming

### 1. Add the dependency (public npm, no tokens or registry config needed)

```sh
pnpm add -D @autotelic/plumb
```

### 2. Register the plugins in your oxlint config

Point `jsPlugins` straight at the installed package: no copies, updates are just a version bump:

```ts
// oxlint.config.ts
jsPlugins: [
  { name: "plumb", specifier: "@autotelic/plumb" },
  { name: "plumb-effect", specifier: "@autotelic/plumb/effect" },
],
rules: {
  "plumb/no-builtin-throws": "error",
  "plumb-effect/guarded-op-must-return-effect": "error",
},
```

If your setup does not resolve package exports for plugin specifiers, point directly at the compiled files instead (the package ships `dist/` only):

```ts
jsPlugins: [
  { name: "plumb", specifier: "./node_modules/@autotelic/plumb/dist/index.js" },
  { name: "plumb-effect", specifier: "./node_modules/@autotelic/plumb/dist/effect/index.js" },
],
ignorePatterns: ["node_modules/**"],
```

### 3. Or enable whole plugins with the shared rule sets

Each rule set enables every rule in its plugin at `error`, and grows automatically when a release adds rules. Spread it into `rules`, then override individual rules after it. This needs a JS/TS config (`oxlint.config.ts`), since `.oxlintrc.json` can't import modules.

```ts
// oxlint.config.ts
import { defineConfig } from "oxlint";
import { plumbRecommendedRules, plumbEffectRecommendedRules } from "@autotelic/plumb/configs";

export default defineConfig({
  jsPlugins: [
    { name: "plumb", specifier: "@autotelic/plumb" },
    { name: "plumb-effect", specifier: "@autotelic/plumb/effect" },
  ],
  rules: {
    ...plumbRecommendedRules,
    ...plumbEffectRecommendedRules,
    "plumb/require-jsdoc-on-exported": "off",
  },
});
```

The rule ids assume each plugin is registered under its own name: `plumb`, `plumb-effect`, `plumb-react`.

### 4. Catalog rules (`plumb-ui`)

`plumb-ui` is separate from the recommended sets because it needs a generated manifest. Point it at the file `cutlist build` writes:

```ts
// oxlint.config.ts
jsPlugins: [{ name: "plumb-ui", specifier: "@autotelic/plumb/ui" }],
rules: {
  "plumb-ui/no-deprecated-parts": [
    "error",
    { manifest: "tools/ui-catalog/plumb-ui.config.json" },
  ],
  "plumb-ui/no-off-token-color": [
    "error",
    { manifest: "tools/ui-catalog/plumb-ui.config.json" },
  ],
  "plumb-ui/no-slop-copy": ["error", { allow: [] }],
},
```

The manifest option is a path or an already-decoded manifest object; it defaults to `tools/ui-catalog/plumb-ui.config.json`. A part is a promise: the catalog records `status: deprecated` and `useInstead`, and the rule makes an unmigrated import visible at the call site. If the manifest cannot be read, the rule reports nothing rather than inventing a migration.

`no-off-token-color` applies the same lookup to the manifest's top-level `colors`, the closed set cutlist extracts from the theme config and color variables. A color-utility class must name a member of that set (with the usual non-color readings excluded: `text-sm` is a size, `border-2` a width, `divide-x` an axis). Hard-coded values are reported as hard-coded: the fix is a declared shade, or growing the set in the token source — where `cutlist palette` can import one. When the set has a scale's root (`red`), any of its shades passes; the manifest's flat keys cannot tell a real shade from an invented one, and shade completeness is cutlist's job.

`no-slop-copy` is the copy equivalent of a closed set: a short default list of performative marketing phrases (`elevate your`, `supercharge your`, `unlock your`, `seamless`, `intuitive`, `not just a`, `ready to unleash`, and the rest in `DEFAULT_TERMS`). The heuristic is lexical and high-signal on purpose — bare verbs are not terms, and multi-word forms are anchored on the possessive, so "elevate the window" and "transform the tree" pass. It scans JSX text and string/template literals, skipping import/export specifiers, class-name attributes, URLs and paths, property keys, comments, and test files. Options are `terms`, which replaces the default list, and `allow`, case-insensitive substrings that clear a string (use it for a product that genuinely needs a phrase). Like the catalog rules it reads no external input and fails quiet.


## Repo-local guardrail plugins

Some rules are nobody's package: they encode one repository's own decisions ("ask the
policy engine, never the shared instance", "no role literals in a handler"). Write them
as a local jsPlugin beside plumb, registered the same way:

```ts
jsPlugins: [
  { name: "plumb", specifier: "@autotelic/plumb" },
  { name: "authorization", specifier: "./tools/oxlint/guardrails/authorization.cjs" },
],
rules: { "authorization/no-direct-shared-client": "error" },
```

One rule of thumb, learned the hard way: **the rule's path scope is a policy decision,
so it belongs in config, not in the rule.** A guardrail scoped with a hardcoded path
test ("handlers only") permanently exempts every file outside the path — and the file
that escapes is, in practice, the one with the bug the rule exists to catch. A real
case: a "never read the shared `fastify.oso`" rule scoped to `handlers/` left a direct
read in `shared/` live forever, because the ratchet could never collect it.

Instead, take the scope from the config's `settings` and name the exemptions there, so
the boundary is reviewable and the exempt file is at least written down somewhere:

```js
create(context) {
  const options = context.options[0] ?? {}
  const include = options.include ?? ["/handlers/"]
  const exempt = new Set(options.exempt ?? [])
  if (!include.some((part) => context.filename.includes(part))) return {}
  if (exempt.has(context.filename)) return {}
  // ...
}
```

```ts
rules: { "authorization/no-direct-shared-client": ["error", { include: ["/src/"], exempt: ["src/plugins/policy/index.ts"] }] }
```

The exempt list is where the debt lives in daylight: a file named there is a finding
waiting for its zeroing batch, not a file the rule was never allowed to see.

## Using Plumb with ESLint

Every plugin is ESLint-compatible, so the same rules run under ESLint with the same findings. Use this where Oxlint can't parse the files: Astro, Vue and Svelte templates. Pair ESLint's framework parser with `@typescript-eslint/parser` for the script parts, and keep Oxlint for plain TypeScript if you want its speed.

```js
// eslint.config.js
import astroParser from "astro-eslint-parser";
import tsParser from "@typescript-eslint/parser";
import plumb from "@autotelic/plumb";
import { plumbRecommendedRules } from "@autotelic/plumb/configs";

export default [
  {
    files: ["**/*.astro"],
    languageOptions: {
      parser: astroParser,
      parserOptions: { parser: tsParser, extraFileExtensions: [".astro"] },
    },
    plugins: { plumb },
    rules: { ...plumbRecommendedRules },
  },
];
```

Vue (`vue-eslint-parser`) and Svelte (`svelte-eslint-parser`) work the same way: swap the parser and file glob. Register the plugins under the same names as in Oxlint so rule ids, and the shared rule sets, line up across both linters.

If you type-check an `eslint.config.ts`, the plugin objects need a cast: Oxlint's `Plugin` type allows `meta.fixable: null`, which ESLint's type doesn't. The runtime objects are what ESLint expects.

## Updating

```sh
pnpm up @autotelic/plumb          # bump to the latest published version
```

## Releasing (maintainers)

Releases publish to public npm automatically when a GitHub Release is published; the `Publish` workflow runs `pnpm check` and `pnpm build`, then runs `npm publish` authenticated with the `NPM_PUBLISH_TOKEN` repository secret.

1. Update `version` in `package.json` and merge.
2. Create a GitHub Release for `vX.Y.Z`.
3. The workflow publishes to npmjs; verify the package version on npm.

## Development

```sh
pnpm install
pnpm check   # lint + typecheck + test + rule/config consistency
```
