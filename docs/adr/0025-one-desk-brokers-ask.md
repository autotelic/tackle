# ADR 0025 — one desk, brokers ask

Status: accepted
Date: 2026-12-10

## Context

Three systems can hold or grant a credential: Deadbolt (the human's vault, device-local, Touch ID,
host-pid-scoped broker), Doppler (the fleet's configs, service tokens, central rotation) and
Executor (org accounts over MCP, policy, approvals). Each can ask a human something. The factory
already has one place where humans decide — the desk.

## Decision

1. **The desk is the only human gate for workstream actions.** A broker may request; it may not
   decide a merge, a spend or a delete.
2. **Deadbolt is the host-side broker for personal credentials.** Its `run --broker` gives a
   placeholder and a loopback URL; `run` taint refuses the command further daemon reads; output is
   masked. It cannot reach inside a guest (pid/ancestry), so a bench uses a different sink.
3. **Doppler is the fleet's config.** Its service token may itself be held by Deadbolt and brokered
   to the Doppler CLI (`--api-host` pointed at the broker route), proven end to end. A Doppler
   token never enters a guest: the CLI caches secrets on disk and a revoked token can still serve
   them.
4. **`msb --secret` is the guest sink for public HTTP(S).** The guest holds a placeholder; the
   egress proxy substitutes. It does not redact responses, does not serve host/loopback targets,
   and does not cover Postgres or SSH.
5. **A bench-local credential (the database password) is generated per bench and is not a brokered
   secret.** It protects nothing outside the VM; it is not a lease.
6. **Every use is one ledger row**, never a value.

## Consequences

- A capability manifest carries `{ account, tier, via, ref }`; the stack holds references, never
  values.
- Postgres needs either a boot-injected bench-local credential or a host proxy; pgbouncer in front
  of a shared database is a different topology and is not the default.
- A response that reflects a credential can leak it to the guest; a host-side broker (Deadbolt) is
  the safer path when the API echoes.
