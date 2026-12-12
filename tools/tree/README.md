# tree

The linter for a filed ticket tree. Not a fifth tool: it judges no code, it holds the _shape_
of what a planning session wrote, so the defects a rewrite actually produces are found by a
machine instead of by the next reader (TREE.md, phase 7).

## Shape

```
tools/tree/
├─ src/
│  ├─ lint.ts        the rules as one pure function over (title, body)
│  ├─ main.ts        the front door: a manifest in, findings out, exit code for CI
│  └─ lint.test.ts   a canonical ticket, one mutation per rule
└─ tsconfig.json     extends the base config; noEmit
```

Dependency-free by design — Node built-ins only — so `node src/main.ts` runs the source
directly. It joins the workspace only so `pnpm check` reaches its tests.

## Use

```sh
node tools/tree/src/main.ts /tmp/tree/manifest.json                     # text findings
node tools/tree/src/main.ts /tmp/tree/manifest.json --format json       # for a queue
node tools/tree/src/main.ts /tmp/tree/manifest.json --doctrine /tmp/tree/doctrine.md
node tools/tree/src/main.ts /tmp/tree/manifest.json --strict            # warnings fail too
```

The manifest is what the filing session exports from the tracker after filing — either a bare
array or `{ "tickets": [...] }`, each entry `{ identifier, title, body }`. Export into `/tmp`,
never into the judged repository: the tree's own files must not enter the tree it describes.

## What it guarantees

- **The frame, not the prose.** The blocks in order, the one-liner before them, the standing
  doctrine block before `## Why`, the check last, a quote that is quoted, a `Blocked by:` that
  kept its identifier, a check whose fence carries an executable, and a zero with an anchor
  beside it in the same section.
- **An anchor is a marker, not an inference.** Only a command block whose first comment line
  starts with `anchor:` is an anchor and takes no pair; any other comment belongs to a fact. This
  is what keeps `measured-pair-count` honest when people explain their commands.
- **The check is read as a transcript.** A command fence followed by its recorded output, then
  the anchor command and its output. Output fences are not mistaken for commands — that is how
  a check passes while printing nothing runnable.
- **Warnings are findings, not noise.** A printed `0` with nothing beside it is exactly the
  check that is green and says nothing; it is a warning so `--strict` can make it a gate.
- **The closing record is checked, not trusted.** `## Measured` is empty at filing and filled at
  close; once it has content, `at: <short sha>` is required, so is a `before: <n> · after: <n>`
  pair per fact, and the first `before` must equal what the check printed. A before and after with
  no tree behind them is folklore, and a second copy of the before number is drift.
- **A doctrine block is verbatim or absent.** `--doctrine` takes the file's `## Doctrine`
  section — the block the filing session generated from the repo's conventions — and requires
  it in every live ticket, unchanged. A file without that section is an error, not a fallback:
  requiring all of `AGENTS.md` verbatim would pass a check that means nothing.

## Not yet

- The gate arithmetic (≤ 3 gates, ≤ 2 weeks, ≤ 3 days, ≤ 18 leaves) is a tree-level rule and
  the manifest does not carry parents yet; adding `parent` would let `lint` hold the collapse in
  phase 4 as well.
- The anchor's _quality_ is not checked, only its presence: `authorization` (527 files) passes
  where `multipart` (44) would be right. A count of the anchor's matches would make breadth a
  finding, and it needs a repository to count in.
- **The closing record's `after` is unverified.** A linter can hold that `before` equals what the
  check printed and that every fact has a pair; it cannot know the after was measured on the tree
  the sha names. A reader can re-run it. Green here is not a measurement of the after.
- Nothing here talks to a tracker. Filing, identifier capture from the create response's `url`,
  and relation capture are the session's job (TREE.md, "Mechanics"); this file is what they are
  checked against.
