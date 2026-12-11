# ADR 0017 — a pass gets its own durable journal

Status: superseded by ADR 0028 (the journal is the conversation)
Date: 2026-11-29

## Context

ADR 0015 gave the worker a Pi Durable journal at `~/.factory/durable/<workstream>.sqlite` and
called the agent's position durable. In a room the same file lives at `/room/durable/<workstream>`
(projected from the room's state directory), and its jsonl storage keeps the whole conversation in
`main.jsonl`. A journal is replayed into every model request, so one journal per workstream grows
with the number of passes and every call carries all of them.

Room worker pass 105 failed before the model answered:

```
agentos_bridge::queue_tracker v8_cpu_time_ms 30000/30000 exhausted
```

The room's durable journal `main.jsonl` had grown to ~584KB. A fresh journal works; the accumulated
conversation is what does not fit. The work in the guest is proportional to the transcript that
crosses the bridge, and the guest stops the VM when a bounded resource bucket is spent.

## Decision

1. **The journal key is the pass.** `passJournalKey` (`packages/board/src/factory/pass-journal.ts`)
   returns `<workstream>.pass-<n>`, and the worker opens
   `$FACTORY_DURABLE_DIR/<that key>` (`.sqlite` on the host, a directory holding `main.jsonl` for
   the room's jsonl storage). A pass starts from its own prompt.
2. **Crash resume inside a pass is preserved.** The key is a function of the pass number, so a
   pass replayed after a crash reopens the journal it wrote, and its `requestId` (now derived from
   the journal name, the workstream and the prompt) reuses the submission instead of appending a
   second copy.
3. **The kernel stamps `FACTORY_PASS` and `FACTORY_PASS_JOURNAL`** in the worker environment
   (`runPass` in `packages/board/src/factory/kernel.ts`), so the worker and the receipt agree on
   one name. The worker falls back to building the same key from `FACTORY_PASS` alone, and to the
   bare workstream name when there is no pass at all — the chief is one long-lived durable session
   (ADR 0016), not a sequence of passes.
4. **Cross-pass history is not carried.** The only continuity is `FACTORY_PASS_HANDOFF`: one line
   summarised from the _previous receipt_ (pass, status, exit, phase, short commit, event ids),
   bounded to 600 characters by `passHandoff` and again to 1200 by the worker. The receipt is still
   the pass record (ADR 0009); this is a summary of a record, not a second store.
5. **No second state store.** Nothing new is written: the journals are Pi Durable's, the summary is
   derived from the receipt that already exists.
6. **A bound pass recycles the VM.** The factory stops the room's supervisor and boots it again
   before the worker starts, because the 30s `v8_cpu_time_ms` bucket is per VM and has no
   configuration surface. The receipt carries `vm.cpu` as an estimate parsed from the sidecar's
   own 80%/100% warnings; an exhausted bucket is a distinct desk card, not a no-work pass.

## The AgentOs limit boundary (checked, and it is real)

`AgentOs.create({ limits: { jsRuntime: { cpuTimeLimitMs, wallClockLimitMs } } })` is set by
`createAgentOsRoom` (`packages/room/src/AgentOs.ts`), and it _is_ forwarded: Core passes
`limits: options?.limits` straight into the sidecar's `createVmConfig`
(`@rivet-dev/agentos-core/dist/agent-os.js`, the `createVmConfig` literal), and the sidecar's own
schema accepts `limits.jsRuntime.cpuTimeLimitMs` (`dist/options-schema.js`, `jsRuntime`). The
sidecar enforces it on the script path: `ERR_SCRIPT_CPU_BUDGET_EXCEEDED` / "Script execution
exceeded the CPU-time budget (limits.jsRuntime.cpuTimeLimitMs)".

That is not the limit that failed. The message names
`agentos_bridge::queue_tracker` — `crates/bridge/src/queue_tracker.rs` in the native sidecar — which
tracks _bounded resource buckets_ (`queue`, `memory`, `cpu`) per VM and reports
`bounded limit exhausted` when one is spent. The bucket that ran out is `v8_cpu_time_ms`, with a
default of 30000. `AgentOsLimits` (`@rivet-dev/agentos-core/dist/agent-os.d.ts`) has no field for
the queue tracker's buckets: `resources` covers processes, fds, sockets, filesystem and WASM, and
`jsRuntime` covers the exec-path CPU/wall/heap guards and buffers. So there is no configuration
that raises it, and a larger `cpuTimeLimitMs` would not have saved pass 105.

The boundary to state plainly: **the room configures the guest's per-script CPU limit; the bridge
enforces a cumulative per-VM V8 CPU bucket the room cannot configure.** Until Core exposes it, the
only durable lever is less guest work per pass — which is what a per-pass journal is.

Evidence read for this section: `packages/room/src/AgentOs.ts` (the limits and their comment),
`@rivet-dev/agentos-core@0.4.9` `dist/agent-os.d.ts` (`AgentOsLimits`), `dist/agent-os.js`
(`limits: options?.limits` in `createVmConfig`), `dist/options-schema.js` (`jsRuntime`), and the
`agentos-native-sidecar` binary's strings (`agentos_bridge::queue_tracker`, `bounded limit
exhausted`, `v8_cpu_time_ms`, `limits.reactor.*`, `ERR_SCRIPT_CPU_BUDGET_EXCEEDED`).

## Consequences

- A room-bound pass costs what its own prompt costs, not what every earlier pass cost. The journal
  a pass opens is small and stays small.
- A worker no longer "remembers" the earlier passes by itself. Anything a later pass must know has
  to be in the prompt, the receipt line, the worktree, or the project documents. That is the
  intended direction: the factory's record is the receipt and the repository, not a chat log.
- Journals accumulate one file per pass under the durable directory. `~/.factory/durable` and a
  room's `durable/` directory are pruned by hand or by a later cut; nothing reads an old pass's
  journal.
- `packages/board/test/pass-journal.test.ts` holds the key and handoff shapes, and
  `packages/board/test/room-vm.test.ts` holds the stamped environment and the key changing with
  the pass.
