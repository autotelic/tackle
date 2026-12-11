# ADR 0024 — providers dispatch by backend; a missing backend is a refusal

Status: accepted
Date: 2026-12-10

## Context

The local substrate is microsandbox; the escape hatches are Archil and E2B. They differ in ways the
stack cannot paper over: Archil and E2B are `linux/amd64`, have no live memory fork, hand back a
provider URL rather than a host port, and inject credentials differently. A single local-only
provider would make the first hosted adapter a redesign.

## Decision

1. **`BenchSpec.backend` names where a bench runs**, and `arch` names the guest. Both are in
   `protocol/factory`; neither is inferred.
2. **A registry maps a backend to an engine.** `local` is the first engine. A backend without an
   engine fails with `UnsupportedBackend`; there is no silent local fallback.
3. **The spec is provider-neutral**: `boot` is a command list, `frontDoor` is a port pair,
   `snapshots` is a budget. No msb type crosses the seam.
4. **Preview is a provider.** A local bench publishes a host port; a hosted provider returns a URL.
   Callers receive an opaque URL and switch on `kind`.
5. **Secrets have a sink per backend.** HTTP egress substitution (local, Archil) versus env (E2B);
   the lease record is the same.
6. **A golden is per backend.** A local snapshot is not an Archil branch; the artifact is named by
   the engine, never shared.

## Consequences

- Adding E2B is one engine plus a preview shape; the workstream, gate and capability code does not
  change.
- The 1.1 s warm fork is a local property. Hosted backends must be measured, not assumed.
- A plan that names an unimplemented backend fails at reconcile with a reason, not at runtime with
  a missing command.
