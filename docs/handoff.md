# Handoff — treadle / factory fit

Current as of 2026-12-01 07:25 MST, repo `f3360c27`. Supersedes the 2026-11-21 handoff
(`3f60acb`); its C1–C10 plan is in git history, and the live route is now room/board/mailbox,
not bench/shop.

## 1. State in one paragraph

Two Treadle loops are running on this machine, both from the **workspace package**
(`~/Projects/tackle/packages/treadle/src/run-loop.ts`), not the standalone
`~/Projects/treadle`: `com.treadle-collab` (target `~/Projects/shakti/fb-collab-loop`, tracker
`~/Projects/shakti/collab-issues`) and `com.treadle-calendar` (target
`~/Projects/shakti/fb-calendar-loop`, tracker `~/Projects/shakti/deliveries-calendar-issues`).
No `board`/factory daemon is running. The factory kernel in `packages/board/src/factory` still
implements its own pass engine and does **not** invoke Treadle. The single most likely next
action is to decide whether to land `docs/tech-seams.md` cut 6 (kernel invokes Treadle's
run-pass/receipt seam) or explicitly keep the duplicate and write down why.

## 2. The fit in one paragraph

- **Treadle is the inner loop**: one repo, one session at a time, a tracker queue,
  deterministic checks the agent cannot run itself, checkpoints, receipts, budgets,
  rules→actions, maintenance.
- **Room + board + mailbox are the outer factory**: a durable place per scope, presence/fleet
  and a queue across machines, one owner (lease) per workstream, a desk, and durable mail.
- **They overlap at exactly one layer: the pass lifecycle.** `docs/seam.md` specifies the
  composition — the kernel generates a `loop.config.ts` per pass outside the worktree, spawns
  Treadle, reads the `Receipt`, and keeps lifetime/lease/phase/cursors/desk; Treadle gets the
  ticket and pass caps only. `docs/tech-seams.md` calls this "the largest duplicate"; cut 6 is
  the planned fix.
- **Verified current:** `rg -n treadle packages/board/src` returns nothing.
  `packages/board/src/factory/kernel.ts` still has `runPassInner` (~1050), `promptOf` (~721)
  and `writeReceipt` (~621). The seam is spec + fixtures (`packages/board/test/factory-fixtures/seam/`),
  not implementation.
- **Do not build a second pass engine.** If the factory needs a pass, invoke Treadle's
  `run-session` and read its receipt; keep the factory's event log and checkpoint, which are
  factory state, not pass state.

## 3. Machines and paths

- This machine (Mac mini): the live loops, launchd, the vault mirror. Vault:
  `/Users/home/vaults/main`; hub `/Users/home/backups/main.git`.
- Engine source (live): `~/Projects/tackle` — clean, `main == origin/main` at `f3360c27`.
- Standalone engine (stale): `~/Projects/treadle` at `475a7ca`; its `HANDOFF.md` is the vault
  arrangement note, not the live state. Do not expect edits here to affect the running loops.
- Live targets: `~/Projects/shakti/fb-collab-loop`, `~/Projects/shakti/fb-calendar-loop`.
- Live trackers: `~/Projects/shakti/collab-issues`, `~/Projects/shakti/deliveries-calendar-issues`.
- Plists: `~/Library/LaunchAgents/com.treadle-{collab,calendar}*.plist`.
- Logs: `~/Library/Logs/treadle/{collab,calendar}-*.log`.
- State: `~/.treadle/` plus per-repo subdirs; calendar sets
  `TREADLE_STATE_DIR=/Users/home/.treadle/calendar`.

## 4. Files of record

- `docs/seam.md` — workstream → Treadle `LoopConfig` mapping; what is deliberately not passed
  (`phase`, `cursors`, `lease`, `desk`, `deps`, `autonomy`, `rules`, `pr`, `sow`).
- `docs/tech-seams.md` §6 (cut 6) and the duplication register — the pass lifecycle is the
  largest duplicate.
- `docs/factory-goal.md` §"Relationship to Treadle and Pi goal-x" — Treadle owns queue/checks/
  rules/maintenance; the factory workstream owns lifetime/events/passes/rooms.
- `docs/factory-plan.md` Phase 1 — "New kernel; Treadle stays the worker runner."
- `docs/workstream.md` — the object and its invariants.
- `docs/shop.md` §2.6 and §7.2 — "What to take" from Treadle and "Adopt, do not rebuild."
- `docs/at-seam.md` (line ~897) — "Never both": under a shop, a plist points at the bench, never
  at Treadle; standalone keeps its plist.
- `packages/treadle/README.md`, `GLOSSARY.md` — loop/session/pass/checkpoint/receipt vocabulary.
- `packages/board/README.md` — factory commands (`adopt`, daemon, presence).
- `~/Projects/shakti/fb-collab-loop/loop.config.ts` — symlink to
  `../collab-issues/loop.config.ts`.
- `~/Projects/shakti/fb-calendar-loop/loop.config.ts` — a **copy**, not a symlink (see §6).

## 5. Decision ledger

Decisions established or corrected this session:

- **The live engine is the workspace package, not the standalone repo.** The plists run
  `~/Projects/tackle/packages/treadle/src/run-loop.ts`. This is the operational convergence;
  the factory-kernel convergence has not happened.
- **The factory is composition, not a fourth component.** Room (place), board (shop/queue/
  presence/factory kernel) and mailbox (durable fenced mail) compose into the factory. There is
  no `factory` service that owns the truth.
- **The only real overlap is the pass lifecycle.** Everything else is complementary: Treadle
  has no rooms, fleet, presence, desk, mailbox or cross-machine lease; the factory has no
  rules engine, maintenance loop, escalation/nightly machinery, frontier budget or TelePi.
- **Cut 6 is not landed.** `packages/board/src` has no Treadle reference. The kernel's
  `runPassInner`/`promptOf`/receipt path is still the second implementation.
- **Trust `git status`, not memory.** This checkout was earlier believed to be 58 behind
  `origin/main`; it is now clean and equal to `origin/main` at `f3360c27`.
- **`docs/handoff.md` was stale** (last written at `3f60acb`, 2026-11-21); this file replaces
  it. The old C1–C10 plan and mailbox-ledger item are in git history and `docs/threads/`.

Open / pending:

- **Land cut 6 or defer it?** The question that closes it: does the factory kernel need its own
  pass engine for any worker kind (e.g. `intercom:<session>`), or can every worker be a Treadle
  process with a generated config? Cut 6's proof test is
  `packages/board/test/kernel-treadle.test.ts`: a stub session exiting 2 creates exactly one
  desk item and no checkpoint; exiting 0 records Treadle's receipt and the checkpoint.
- **Which engine location is canonical?** Workspace package (live) vs `~/Projects/treadle`
  (stale). Decide whether to archive the standalone repo or make it a pointer, before the two
  drift further.
- **Do the two live loops become factory workstreams?** If yes, `board adopt` + a room, and
  disable the standalone plists ("Never both"). If no, leave them as standalone loops and
  don't run a shop over the same repos.
- **Is Treadle the outer loop or the factory's executor?** `docs/factory-goal.md` leaves this
  explicitly undecided; the current direction is executor.

## 6. Live systems

- `com.treadle-collab` and `com.treadle-calendar` are launchd jobs under
  `doppler run -p joggle -c dev`, `RunAtLoad=false`, `StartCalendarInterval` 06:05 local,
  `KeepAlive.SuccessfulExit=false`, `ThrottleInterval=60`.
- Maintenance/review/watchdog/pr-doctor jobs exist for both loops and are loaded. An empty
  queue is **idle by design** (60s polls); a silent out-log is healthy, not a hang.
- Both loops currently use `glm-5.3-flash` on `opencode-go`; nightly dollars measure retries,
  not rates — judge progress, not dollars.
- **Current health is suspect.** As of 07:20 MST the watchdogs had been writing
  `dead-man: the loop is alive but has written nothing for ~590–645 min with unfinished
  ticket(s) and no pending question` for both loops; loop error logs show `HTTP 429` and
  `fetch failed` (`UND_ERR_SOCKET`). Read the watchdog and loop logs before assuming either
  loop is working, and do not restart blindly — the watchdog may already be cycling them.
- No `board up` / factory daemon is running, so there is no presence/fleet document to read.
- The old `com.treadle-forestbuilder*` and `com.treadle-jig*` plists still exist but are **not
  loaded**. Do not kickstart them; they are not the current loops.

## 7. Quirks and traps

- **Do not re-symlink the calendar config.** `fb-calendar-loop/loop.config.ts` is a copy
  because its symlink pointed at the collab tracker's config for seven hours on 2026-11-30;
  the loop quietly ran collab's tracker, branch, checks and budgets. The watchdog compares the
  two files and journals a mismatch.
- **Two config shapes.** Collab is a symlink into `collab-issues`; calendar is a copy of
  `deliveries-calendar-issues/loop.config.ts`. Edit the real file, then keep the copy in sync.
- **The workspace package is the live engine**, but `packages/treadle` was imported by
  `git subtree` from `autotelic/treadle`; the standalone repo still has its own history and
  `HANDOFF.md`. Treat them as one source or they will diverge.
- **Old docs use bench/shop.** `docs/bench-replacement.md`, `docs/shop.md` and `docs/threads/`
  describe the earlier names; the code and current docs use room/board. Don't rename things
  to match old prose.
- **`docs/seam.md` is a 2026-11-26 snapshot.** Re-read `packages/treadle/src/config.ts`
  (`LoopConfig`) before implementing cut 6; the config has grown since the mapping was written.
- **The factory docs describe a worker that cannot hold the lease.** Passing `lease`, `phase`,
  `cursors`, `desk`, `deps` or `autonomy` down the seam is the failure mode the seam exists to
  prevent. The worker gets the ticket, checks, caps and prompt; nothing else.

## 8. Next actions, ordered

1. **Read the watchdog and loop logs for both live loops** and decide whether the dead-man
   warnings are a real stall or a state-accounting bug. This unblocks every other decision;
   don't touch the loops until it is answered.
2. **Decide cut 6.** If land: `runPassInner` invokes `packages/treadle/src/run-session.ts` with
   a generated config, reads `Receipt`, deletes the duplicate prompt/receipt/budget, and adds
   `kernel-treadle.test.ts`. If defer: record the reason and the worker kinds that justify a
   second engine, so the next session doesn't re-litigate it.
3. **Pick the canonical engine location** — workspace package (live) or standalone repo — and
   archive or pointer the other. This unblocks safe edits to the engine.
4. **Decide whether the two live loops become factory workstreams** (`board adopt` + room) or
   remain standalone. If they move under a shop, remove/disable the standalone plists first
   ("Never both").
5. **Re-verify the seam mapping** against the current `LoopConfig` before writing any adapter;
   add a test that the generated file passes Treadle's own `parseConfig`.
6. **Only then** consider running `board up` for presence and preview; today the factory is
   code, not a running system.
