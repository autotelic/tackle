# Invoking a worker: a model, not an agent

Written while the P0/P1 loop is blocked on `Agent not found: build` from an opencode smoke. Read the source: the
worker runner already exists, and it does not have agents.

---

## 0. A live session can be a worker

A workstream may store its own worker. That is how an existing Pi conversation becomes the worker without being replaced by a fresh `--print` process:

```sh
factory adopt ... --worker intercom:01a1f5c7
# or attach it later:
factory worker --id shakti-v2-feedback-6 --worker intercom:01a1f5c7
```

The kernel recognizes `intercom:<session>` and sends the pass prompt with `pi-intercom ask`. The live session must work in the worktree named in the prompt. `ask` exit `2` becomes blocked-on-human, with a desk item and no checkpoint; a delivery failure is a failed pass. The reply is on the terminal/session transcript, not in the receipt. The ask timeout is five minutes shorter than the pass wall budget so the quality gate still has time.

## 1. What the worker actually is

Treadle drives **one Session through the Pi SDK** (`packages/treadle/src/run-session.ts` → `session.ts`):

```sh
node packages/treadle/src/run-session.ts \
  --repo   ~/autotelic/shakti-perms \
  --cwd    ~/autotelic/shakti-perms \
  --config ~/.factory/configs/perms-1862-pass-7.ts \
  --prompt-file ~/.factory/prompts/perms-1862-pass-7.md \
  --max-turns 200 --timeout-minutes 30 --ask-timeout-minutes 30 \
  --log    ~/.factory/logs/perms-1862-pass-7.ndjson

# exit 0 = completed, 1 = failed, 2 = blocked-on-human
```

`run-loop.ts` is the whole-loop variant. Caps default from the config's `budgets`, so the kernel passes them only
when it wants to be stricter than the workstream's own budget.

## 2. There is no agent to find

`Agent not found: build` is **opencode2's** registry talking. `build` and `plan` are its agent names. Nothing in the
worker path consults them: Treadle spawns a Pi session and Pi has no agent registry in this mode — it has
**models**.

So the question the kernel must answer is _which model_, not which agent:

```jsonc
// generated config, from docs/seam.md
{ "model": { "provider": "anthropic", "id": "claude-sonnet-4-5" } }
```

and the resolution is already strict in the right way: `ModelRuntime.getModel(provider, id)` runs **before any
session exists**, and an unknown pair refuses with `model not in catalog: <provider>/<id>`. That refusal is the
good failure: it happens before a pass is charged.

**If opencode is ever wanted as a worker**, it is a second implementation behind one port — `WorkerRunner` with
`pi` and `opencode` variants, selected by `desired.worker` and defaulting to `pi` — and the opencode variant owns
its own agent names inside itself. What must not happen is the kernel learning an agent vocabulary it then has to
keep in sync with a different tool's phase names.

---

## 3. Exit codes are the whole kernel contract

| worker exit          | what the kernel does                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------- |
| `0` completed        | write the receipt, checkpoint (`refs/bench/<id>` + `VACUUM INTO`), advance the cursor                       |
| `1` failed           | the pass is **charged** and recorded as failed/interrupted; a second consecutive failure raises a desk item |
| `2` blocked-on-human | **no checkpoint**; the question becomes a desk item, the phase becomes `blocked`                            |
| `64` usage           | the kernel generated a bad command — a bug, `infrastructure`, never a workstream state                      |

That is a smaller surface than it looks: `2` is the only exit that creates a desk item, and `1` is the only one
that may repeat.

---

## 4. The prompt file

The kernel writes `~/.factory/prompts/<id>-pass-<n>.md` and passes its path — never a shell-quoted string, and never
the transcript.

```md
# Pass 7 · perms-1862 · phase build

## The one task

Implement refusal responses for the read-policy endpoints (P-AUT-241).

## What woke this pass

review.comment 2048113377 on PR 1862, authored against 7c1d0e9 (current head 55aa5293).
“The refusal path returns 409 here but the doc says 403. Which is it?”

## Constraints

- Do not edit the project description or the SOW.
- Do not merge. Prepare; a human lands it.
- Checks: `jig check`, `pnpm test`. Your pass is refused if warnings/errors rise.

## Where things are

repo ~/autotelic/shakti-perms · PR 1862 · baseline .jig-baseline.json · report .factory/reports/…
```

What it must **not** contain: credentials (the environment carries them, and the config names no secret), the whole
conversation, an instruction to merge, or any lease/generation value — a worker that knows the generation will try
to use it (`docs/seam.md` §3).

One thing it **should** say when the task rewrites a document: a read of a long file ends in
`[Showing lines …]`, a notice about the tool and never part of the file. Two of those notices were
committed into `docs/permissions-overhaul-tree/05-audit.md` in workstream permissions-1862, one of
them replacing the body of section 16 (`report-permissions-1862-1795303503690`, `docs/feedback.md`
§3).

Another, for any pass that reads CI: an empty body is not an empty log. `gh api
…/actions/jobs/<id>/logs` exits 1 and writes nothing when the log contains terminal escape sequences — pass
`--allow-escape-sequences`, or read `gh run view --log --job <id>`, which sanitizes escapes and bounds the
stream (a whole run was 13MB and its failed shard's summary sat past line 58,000, so a byte-bounded read ends in
teardown). `report-enterprise-1854-1795303934346` lost a 171,705-byte body that way and reported its three
failing assertions as unreadable (`docs/feedback.md` §3).

## 5. The gap this exposes: the human channel

`run-session.ts` says it plainly: _“The human channel is the terminal until #14: answer ask_human questions on
stdin.”_ That is fine for a person at a keyboard and **fatal for an unattended kernel**: a pass that asks a human
will sit on stdin until its timeout.

So P1.5 is one adapter, not a redesign — a `HumanChannel` whose `askHuman` writes a desk item and waits for an
answer record:

```
askHuman(question, options?) → desk.item { kind: "decision" | "blocked", choices } → wait(answer | timeout)
   answer   → the pass continues with the text
   timeout  → exit 2, so the kernel parks the phase honestly instead of the worker hanging
```

Until that exists, the honest smoke is `askHumanTimeoutMinutes: 1` and an expectation of exit `2`.

## 7. A repo's boot belongs in its worker, not in the kernel

A pass gets the tree as it is. If a repository's suites need something built first —
workspace packages that `tsc` resolves through `dist`, a generated client, a migrated
database — that is repository knowledge, and the factory must not guess it (`packages/*`
means nothing in a repo that has no pnpm workspace).

The hook already exists: the worker command is `record.worker`, and it can be any executable.
`factory worker --id <id> --worker <command>` sets it, and a daemon or a manual run passes it
straight to the pass.

```sh
#!/bin/sh
# The repo's boot. A build pass writes code and does not build; the phases that run the suite
# need a compilable tree, and a missing build reads as TS2307 in a file nobody touched.
set -eu
case "${FACTORY_PHASE:-build}" in
  build) ;;
  *) pnpm -r build ;;
esac
exec /Users/togmund/autotelic/tackle/scripts/factory-pi-worker.sh
```

A boot that fails exits non-zero: the pass is charged and recorded as failed, which is the
honest outcome — a pass that could not build its own tree should not be reported as done.
A wrapper may deliberately continue after a failed boot (log the tail, run the pass anyway),
but then the pass's suite is broken by construction: anything it closes is closed on a suite
that could not start. That is the same failure as closing a ticket on an unbuildable tree,
moved one layer earlier, so a tolerant boot should be an explicit choice per repo and never the
shape the next repo copies by accident.

Build what the loader needs, not only what `tsc` needs. One workstream measured five builds
before its REST suite would start: two failed at `tsc` (a missing workspace package), one was
a stale file in the parent branch and needed a rebase rather than a build, and two — a
package and `services/db` — failed only at mocha's loader with `ERR_MODULE_NOT_FOUND`,
because the workspace symlink satisfies `tsc` while the runtime needs `dist`. A
`--filter './packages/*'` build therefore covers most of it and misses `services/*`
entirely; `pnpm -r build` runs everything with a build script. The corollary is the reason
this belongs to ready/landing and not to the pass: four of those five failures are invisible
to a build pass, so no amount of care in the pass would have found them.

The environment a wrapper receives is the pass's own: `FACTORY_WORKSTREAM`, `FACTORY_PASS`,
`FACTORY_PHASE`, `FACTORY_PROJECT`, `FACTORY_CONTINUITY`, `FACTORY_PROMPT`. Any per-workstream
resource a repo parameterises — a compose project, a test database, a port — derives from
`FACTORY_WORKSTREAM`, which is stable for the life of the workstream and unique on the host.
A workstream record may also carry a reserved `ports` block, but only when one was allocated at
adoption; `ports.db` is null on at least one live record, so a script must fall back to a port
derived from the id rather than assuming the block exists.
Two workstreams sharing a fixed `docker compose -p` name is a boot bug in the repo's scripts:
the second `down -v` kills the first mid-seed, and the failure surfaces as flakiness in
whichever branch the chief held. Parameterise; do not serialise with a lock, and do not retry —
a retry hides contention and moves it downstream.

## 6. The smoke that unblocks P0

Two runs, both against the _adopted_ worktree and both cheap:

1. **trivial completion** — `--prompt-file` containing “report the branch name and exit; change nothing”, expect
   `0`, a receipt, and an empty `git status` in the worktree.
2. **deterministic block** — a prompt that asks the human a question, `--ask-timeout-minutes 1`, expect `2` and one
   desk item in the record.

If (1) passes and (2) returns `2`, the kernel can run a pass. Everything else — signals, Slack, the reconciler —
sits on top of those two facts.
