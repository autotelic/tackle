# Constraints

The rules this workspace is built under. Every proposal is checked against them; a "yes" to any
question in §5 means the proposal is not ready.

Most of these are expensive to discover twice.

## 1. Repository law

1. **The seam is a format, not a shared runtime dependency.** `@autotelic/protocol` has no
   dependencies, no runtime, no I/O. Tools agree on bytes; they do not import each other.
2. **Two stability classes.** Conformance is public and slow (`protocol`, `jig-cli`, `joggle`,
   `plumb`, `cutlist`, `standin`). The factory is private and fast (`board`, `room`, `treadle`,
   `stack`, `benches`). A private change must not force a public release.
3. **The root `protocol` export is a published contract.** It grows additively only. Factory
   formats live behind `protocol/factory` and never appear in the root export.
4. **Effect is pinned through the catalog** (currently `4.2.1`); Alchemy at `2.0.0-beta.87`;
   `@effect/tsgo`, `oxlint`, `oxlint-tsgolint` and the TypeScript aliases move together, never
   alone. `pnpm check:catalog` enforces the pins.
5. **Type-strippable TypeScript.** No enums, no namespaces, no parameter properties. `.ts` import
   extensions, rewritten at build.
6. **`pnpm check` is the gate.** Format, typecheck, tests, mailbox verify, lexicon compat, catalog,
   package checks, build. Heavy integration suites are serialized; unit suites stay parallel.
7. **A quiet rule is only clean if it looked.** No silent zeros. A gate that cannot run is a
   refusal with a reason, never a pass.
8. **Records live outside the tree.** A repository is never dirtied with factory state. Secrets
   come from the host environment; no `.env.local` loader anywhere in a tool.
9. **One human gate.** The desk decides. Brokers (Executor, Deadbolt, Doppler) may ask; they do
   not decide.
10. **Generation-stamped artifacts.** Snapshots, sessions and gate reports carry
    `{ gitSha, buildHash }`. A mismatch is a typed refusal, never a silent resume.

## 2. Runtime facts (measured, not assumed)

| Fact                    | Value                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------ |
| Local bench substrate   | microsandbox (libkrun/HVF); msb is beta, pin it                                      |
| Local fork              | ~1.1 s, live memory + disk                                                           |
| Bench app cold boot     | ~33 s (tsx + Fastify + plugins)                                                      |
| Disk snapshot / restore | 0.3 s / 0.6–0.9 s; snapshots are reflinked (~0 bytes actual)                         |
| Snapshot export         | ~1.0 GB for a 4.2 GiB logical bench, ~10 s                                           |
| Idle bench memory       | ~478 MB; CoW stays shared while idle, converges under writes                         |
| Fork filesystem budget  | `snapshots.max_filesystem_state_mib: 64` (default 4 fails)                           |
| Node / pnpm / Postgres  | 26.13 / 12.16.1 / 17 (dump header 1.16 needs 17)                                     |
| Hosted providers        | Archil and E2B are `linux/amd64`; no live fork; provider-supplied URLs               |
| Front door              | must preserve Host **including the port**                                            |
| Preview routing         | one port per workstream; the app's domain and subdomains are the app's               |
| Preview domain          | `.localhost` is loopback-forced by macOS and Chrome/Firefox; cross-Mac needs `.test` |
| Preview cert            | `tailscale cert`/`serve` issue only for `<node>.<tailnet>.ts.net`; use a local CA    |
| DNS                     | MagicDNS has no wildcard; split DNS or a local resolver is required                  |
| Bench env contract      | sourced with `set -a`; a bare `.` leaves values invisible to app children            |
| Bench seeding           | stop the postmaster before snapshot; restore dumps `--clean --if-exists`             |
| Local OpenCode host     | `@opencode/sdk` embeds in Node; `database.path` honored, parent dir not created      |
| `msb --secret`          | public HTTPS only; no response redaction; host/loopback is 403                       |
| Deadbolt                | host-pid-scoped broker; a guest cannot use it; never put a Doppler token in a guest  |
| Packaging               | strip `._*` AppleDouble files or `@fastify/autoload` loads them as routes            |

## 3. Ownership

| Concern                  | Owner                                             |
| ------------------------ | ------------------------------------------------- |
| what should exist        | Alchemy local state (`stack`)                     |
| what happened            | the ledger (`board`)                              |
| where work runs          | the Bench provider (`msb`, later Archil/E2B)      |
| what the agent remembers | the Conversation provider (psychoscript sessions) |
| who may touch what       | the Capability provider (Deadbolt/Doppler/env)    |
| is it true               | the Gate (jig/joggle/plumb/cutlist)               |
| who decides              | the desk                                          |

Nothing owns two rows.

## 4. The factory's shape

- A **bench** is one microVM holding one worktree, its services and a terminal.
- A **workstream** is durable intent; a **pass** is an event with a receipt.
- A **conversation** is a resumable session; it outlives its bench and can move between Macs.
- A **golden** is the one warm artifact everything forks from.
- **Target, not implemented:** placement is a policy (`local` first, burst to hosted), recorded
  per bench. No bench record carries a placement field today: the control repo names a `backend`
  and `BenchAttributes` reports it, which is a choice, not a recorded placement decision.

## 5. The check

1. Does it put a runtime dependency across a format seam?
2. Does it make a public package move for a private reason?
3. Does it teach `jig`/`joggle`/`plumb`/`cutlist` about the factory?
4. Does it put canonical state in a tool, a gateway, or the repository tree?
5. Does it assume arm64, a live fork, a host port, or a wildcard DNS that the next backend lacks?
6. Does it need a second approval, a second secret store, or a second code runtime?

If any answer is yes, the usual fix is a field in `protocol/factory`, not an import.
