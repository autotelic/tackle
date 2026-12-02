# TREE

> Before a project has tickets it has a tree, and a tree is a claim about code. This is how
> the claim gets measured, and the shape every ticket keeps afterwards.

The fifth door. `AGENTS.md` says how to work here; `FOREMAN.md` gives the task that does not
end; `ONBOARD.md` and `JIG.md` start a client repository. This one is upstream of all three:
it turns a project description and a SOW into gates and leaves that a stranger can start in
an hour, and it does it the same way every time, because the eight phases are the part that
repeats and the judgement is the part that does not.

## The one rule

**Every row is measured at a recorded sha, never read off prose.** Fetch, record the short
sha, and decide each question with `git grep` at that ref. A tree that says "there is no file
table" without the command that returned zero is a paragraph, not a tree — and a zero is only
evidence when a neighbour beside it counted non-zero.

Measured, in one real project, three zeros against one non-zero decided its whole gate
structure: no file tables, no public route out of 648 operations, no reference to the scanner
whose absence was the actual risk. That is the value of phase 1. Everything after it is
arrangement.

## The eight phases

Each phase has one artefact and one stop condition. Do not start the next phase until the stop
condition holds; every tree that went wrong went wrong by skipping ahead.

| Phase         | Artefact                                                                                                                     | Stop condition                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 0 Preflight   | a sha, a drift finding, a dependency list, a PR list                                                                         | you can state what is actually wrong in one sentence                                    |
| 1 Recon       | one row per mechanism: `path:line`, count at the sha, verdict `exists` / `exists-and-wrong` / `absent` / `belongs-elsewhere` | every mechanism the project names has a row, measured with `git grep`, never from prose |
| 2 Assumptions | every claim in the draft, the command that decides it, `proved` / `disproved` / `partial`, and reversals `R1…`               | no claim lacks a command                                                                |
| 3 Draft       | a deliberately too-granular list of leaves, named after mechanisms                                                           | the shape is visible                                                                    |
| 4 Collapse    | ≤ 3 gates, each ≤ 2 weeks and ≤ 3 days wide; `M`/`P`/`A`/`N` specials; ≤ 18 leaves                                           | each gate's exit is reachable in its window                                             |
| 5 In-flight   | every open PR ahead/behind, attributed to a node                                                                             | nothing in flight is unowned                                                            |
| 6 File        | epics parentless, then specials, then leaves — `G<n> ·`, `<gate>.<n> ·`, `A`/`M`/`P`/`N`                                     | parents and edges verify                                                                |
| 7 Read pass   | every body rewritten by hand to the template                                                                                 | the audit is silent and a stranger can start any leaf                                   |

Phase 4 is where a tree stops being a wish. A gate is ≤ 2 weeks, a leaf is ≤ 3 days, an `M`
must merge first, a `P` is a prerequisite owned by another project, an `A` is a decision the
tree cannot make from code and has to ask, an `N` is refused and recorded so nobody re-derives
it next month. Ten leaves that overlap are not a plan, they are a queue.

## Phase 5, as measured

Phase 5 is the one everyone skips, and it is the one that changes the plan. The list:

```sh
gh pr list --state open --limit 200 \
  --json number,title,headRefName,isDraft,mergeStateStatus,reviewDecision,changedFiles,updatedAt \
  --jq '.[] | "\(.number)|\(.isDraft)|\(.mergeStateStatus)|\(.reviewDecision // "-")|\(.changedFiles)|\(.updatedAt[0:10])|\(.headRefName)|\(.title)"'
```

Attribution, in this order — name is a hypothesis until the diff confirms it:

1. **Branch name.** `feature/documentation-files` → Documentation Files; `loop/<n>` is a
   per-ticket subtree, attributed to the ticket in its commit subject.
2. **The diff's symbols.** `git grep -l 'access_link' origin/<branch> -- services packages`.
   This is what proved one branch had no `access_link`, which moved a downstream project's
   whole first gate.
3. **Ancestry.** `git merge-base --is-ancestor origin/<a> origin/<b>` — necessary, never
   sufficient: two `loop/` branches carried the same files without sharing history.
4. **Distance.** `git rev-list --left-right --count origin/develop...origin/<branch>`.
5. **The node.** Every PR gets a ticket key or an explicit verdict: `⇢ #1862`,
   `⊘ duplicate` (with what it duplicates), `⊘ superseded`.

The reading that mattered: 55 open PRs, 6 branches, **0 merges**, each new branch stacking
300+ commits on an unmerged base. A downstream project is then not "waiting on a dependency",
it is adding a layer to a stack with no merge plan — which is a different first gate.

## The ticket

The template. Write the one-liner first — if it needs jargon it is not one ticket — and write
the check last and never transform it again.

```md
**In one line:** the ticket in a sentence, no jargon.
**Blocked by:** 0.3 (AUT-432) · 1.6 (AUT-439)
**Blocks:** 2.3 (AUT-442)

## Doctrine (the same in every ticket in this SOW)

- generated from the repository's conventions file at filing time — never retyped by hand

## Why

two sentences: what breaks without it.

## From the SOW

> the SOW's own sentence, blockquoted. Quote both sides when the initiative and the project
> description disagree; that disagreement is the strongest ticket in the tree.

## What must be true

- 2–3 bullets a stranger could check.

## Done when

one line.

## The shape of the change

old behaviour → new behaviour, and the guard that holds it.

## Where to start

`path:line` — what it shows, a permalink pinned to the sha, the snippet inline.

## The check

the command, its recorded output, the claim, and "re-run it before starting".

## Measured

empty at filing. At closing: the sha, and one `before: <n> · after: <n>` pair per fact.
```

The doctrine block sits between the metadata and `## Why`. It is the standing ethos block,
different in every repository and identical in every ticket of one tree: the filing session
generates it from the repository's own `AGENTS.md`, because a reminder that survives a skim
is worth more than a paragraph someone retyped once.

## The check is a transcript

The check is the block that decides whether the ticket was ever true, so it is written as what
a terminal showed — a command fence, its recorded output, then the anchor:

````md
```sh
git grep -rnE 'uploaded_by_user_id|created_by_company_id' -- services packages | wc -l
```

```
0
```

```sh
# anchor: non-zero proves the search ran, so the 0 above is absence, not a typo
git grep -rli 'multipart' -- services packages | wc -l
```

```
44
```
````

Three rules earn that shape:

- **A lone zero is theatre.** A typo'd symbol returns the same `0` as an absent one, so every
  zero check carries a neighbour that must be non-zero.
- **The anchor is the nearest narrow symbol a typo would actually mangle.** `multipart` (44
  files) discriminates; `authorization` (527 files) does not — an anchor that broad cannot
  move when the subject is renamed.
- **Prefer the transcript to the one-block `echo` form.** Folding both counts into one `echo`
  block reads better in a terminal and is invisible to `tools/tree`, which reads the fences;
  the transcript is the form a machine can hold.
- **An anchor is marked, never inferred.** A command block is an anchor only when its first
  comment line starts with `anchor:`; every other comment is ordinary prose and leaves the block a
  fact. Inferring the anchor from a comment's presence is the bug that makes a fact count as an
  anchor, which drops the fact count and lets a later pair go unchecked. A fence is a command when
  one of its _uncommented_ lines starts with an executable; a fence of commented-out commands runs
  nothing and is output, not a check.

## Two modes: filing and closing

`## Done when` states the direction — the promise a human reads — and stays one line at filing.
The numbers live in one place each: the before in the check's transcript, the after in
`## Measured` at closing, with the sha that produced both.

- **`## Measured` is empty at filing.** The after does not exist yet, and a required field gets a
  placeholder; a placeholder in a numeric slot is a number a later reader takes for a measurement —
  a lie with a citation.
- **At closing it holds `at: <sha>` and one `before: … · after: …` pair per fact.** Pair _i_ is
  checked against fact _i_'s recorded output, and the number of pairs must equal the number of
  fact commands in `## The check`; an unpaired fact or an unchecked pair is a finding. Two copies
  of one number drift, so the check's copy is the only one that counts.
- **A fact's evidence is its own command block.** Two facts are two blocks, not one sentence with
  two numbers, because a sentence has no output to compare. A fact may carry any comment; only an
  `# anchor:` comment makes a block an anchor, and an anchor never takes a pair. A multi-line
  output is compared by its first line — the line the pair names — and both sides are trimmed, so
  `331` and `331 ` are the same count.

This is the ticket-shaped version of `.jig-baseline.json`: the before is committed, the closing
run produces the after, and the diff between them is the review.

## What the linter holds, and what only a reader can

`tools/tree` is mechanical, dependency-free, and reads a manifest the filing session exports
from the tracker:

```sh
node tools/tree/src/main.ts /tmp/tree/manifest.json --doctrine /tmp/tree/doctrine.md
```

`/tmp/tree/doctrine.md` is the block the session generated from the repository's `AGENTS.md`.
The linter refuses a file with no `## Doctrine` section rather than accepting a whole
conventions file as one — a check that accepts anything is the check the other rules exist to
avoid.

| Rule                                                      | Severity | The defect it catches                                                                                 |
| --------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `title-shape` / `title-separator`                         | error    | a title that is not `<gate>.<n> · mechanism`, or that carries a second `·`                            |
| `one-liner-missing`                                       | error    | no `**In one line:**` before the first heading — usually the sign it is two tickets                   |
| `blocked-by-missing` / `blocks-missing`                   | error    | the dependency was dropped, so the tree reads as a list                                               |
| `blocked-by-shape` / `blocks-shape`                       | error    | a reference without its identifier (`0.3` and not `0.3 (AUT-432)`)                                    |
| `heading-missing` / `heading-duplicate` / `heading-order` | error    | the blocks, mangled by a rewrite — a second `## Done when` reads as two competing definitions of done |
| `check-not-last`                                          | error    | any heading after `## The check` except the closing record                                            |
| `fence-unbalanced`                                        | error    | an odd fence count — a code block swallowed the rest of the body                                      |
| `sow-quote-missing`                                       | error    | a paraphrase where the SOW's own sentence was required                                                |
| `must-be-true-count`                                      | error    | zero, one, or five claims; the template holds two or three                                            |
| `done-when-empty`                                         | error    | nothing to witness                                                                                    |
| `check-command-missing`                                   | error    | a check whose fences carry no uncommented executable — a description, not a check                     |
| `check-claim-empty`                                       | error    | `**What is true today.**` present and empty                                                           |
| `check-vacuous-zero`                                      | warn     | a printed `0` with no anchor beside it in the same section                                            |
| `measured-sha` / `measured-pair`                          | error    | a filled closing record with no `at:` sha, or no `before`/`after` pair                                |
| `measured-pair-count`                                     | error    | a pair per fact in one direction and not the other: an unchecked pair, or an unpaired fact            |
| `measured-output-missing`                                 | error    | a fact whose before has no recorded output to be checked against                                      |
| `measured-before-drift`                                   | error    | pair _i_'s `before` disagrees with fact _i_'s output — the number that drifted                        |
| `doctrine-misplaced` / `doctrine-duplicate`               | error    | the standing block after `## Why`, or twice                                                           |
| `doctrine-missing`                                        | error    | `--doctrine` named a block and a live ticket does not carry it verbatim                               |
| `where-to-start-location`                                 | warn     | no `path:line`, so the next session searches for the seam                                             |
| `one-liner-long` / `done-when-long`                       | warn     | the block that has become a paragraph                                                                 |

It cannot tell you whether `## Why` names the right consequence, whether a recon verdict is
honest, whether the gate split is right, whether the quoted sentence is the _contradiction_ worth
quoting, whether an anchor is narrow enough (`authorization` at 527 files passes where `multipart`
at 44 discriminates), or whether the after was measured on the tree its sha names — a reader can
re-run that, a linter cannot. Green means the shape is right, never that the numbers are. Those are readings, which is why phase 7 is a separate phase: a regex rewrite of
already-filed bodies mangled four revisions in a row. The linter finds what such a rewrite
broke; it does not do the rewrite.

## Mechanics against a tracker

- **The create response carries `{id, title, description, url}` — and nothing else.** No
  `identifier`, no `parent`, no `state`. The identifier is in the URL:
  `/\/issue\/([A-Z][A-Z0-9]*-\d+)\//`. Capture `{id, identifier}` at creation from `{id, url}`
  and never re-list; the re-list-by-title-prefix habit exists only because someone looked for a
  field that is not there. `archiveIssue` takes `issueId`, not `id` — the two names differ
  across one tool surface.
- **Batch ≤ 6 tickets per call, retry each call 3×.** The failure mode is a rejected call
  (`Fetch failed`), never a partial payload: a retry is safe, a half-filed batch is not.
- **Order is epics → capture → children with `parentId`.** Creating children first is how
  eleven issues get parented to `undefined`.
- **Relations are write-only.**
  `createIssueRelation {issueId: blocker, relatedIssueId: blocked, type: "blocks"}` answers
  `{success, relation: {id, type, issueIdentifier, relatedIssueIdentifier}}` and no read
  returns it: `getIssueById`, `getProjectIssues`, `searchIssues` and `getIssueHistory` all omit
  relations. Capture every response to `/tmp`; it is the graph's only evidence.
- **A duplicate edge is silently accepted.** Linear renders one entry, so a duplicated relation
  cannot be detected after the fact — record each edge once rather than probing by re-creating.
- **Verify before reporting.** Parents read back against the intended map, plus a body audit:
  duplicate headings, fence balance, one-liner present, `Blocked by:` present, non-empty SOW
  quote, non-empty claim, runnable command, single `·`.
- **The tree's own documents do not go in the judged repository.** Snapshots and facts scripts
  live in `/tmp`; every ticket's command is self-contained (`git grep … | wc -l`) because a
  deleted helper leaves a dangling check.

## Doctrine injection, and the strangler leaf

- **The standing block is generated, not retyped.** The filer reads the repository's own
  conventions file — here `AGENTS.md` — and emits the doctrine block into every live ticket at
  filing time; `--doctrine` holds it there afterwards. Repetition is the point: it is a
  reminder that survives a skim, not information.
- **One strangler leaf per tree, and its only done-when is that the codebase got smaller** —
  hoist three locals, merge two near-duplicates into one variant, delete the superseded path —
  It is a normal ticket: the same template, the same linter, and `## Done when` carrying the
  subtraction. Two facts take two command blocks in `## The check` — one per fact, each with its
  own output — and two pairs in `## Measured`, because one sentence holding two numbers has no
  output to compare and drifts first.
  A tree whose every leaf adds code ratchets delivery, not quality; without an owned ticket for
  subtraction, subtraction is nobody's work.

## Refusals

- No tree documents in the judged repository.
- No tree whose leaves all add code.
- No filing session that edits the SOW or the project description: those are authored intent
  (`docs/seam.md`), and the tree proposes.
- No baseline, no green, no "we will fix it in the follow-up" leaf without a number.
