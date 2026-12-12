# ADR 0022 — the bench is the unit, not the pass

Status: accepted
Date: 2026-12-10

## Context

The factory runs a pass in a worktree, and the product's services live on the host. That split
works until two workstreams need the same port, database or version of a service, and it cannot
answer "where did this run?" with anything better than a path.

Measured on the reference Mac: a warm bench forks in ~1.1 s with its processes and memory intact;
a disk snapshot takes ~0.3 s and is reflinked; a cold app boot is ~33 s. The expensive thing is
the app, not the VM. The worktree bind mount is also the thing that makes a fork lose its files
(EIO on every host mount in a child).

## Decision

1. **A workstream owns one bench**: a microVM with one checkout, its services, and one published
   front-door port. The repository lives inside the bench; git is the boundary to the host.
2. **The golden is the one warm artifact.** `Golden` is built once (image, install, seed, boot) and
   every workstream is a fork on its own port. A cold start is a fallback, not the path.
3. **The boot command is `supervisord -c …`.** Services are supervised in the image; no ad-hoc
   `nohup` from an exec session owns a listener.
4. **A bench is retained.** `delete` snapshots and stops; removing the disk is an operator command.
5. **The front door preserves Host including its port.** The app rebuilds OAuth URLs from it; a
   stripped port is an invalid redirect URI. The seeded redirect URIs are rewritten to the
   workstream's `CONSTRAINT_PORT`.
6. **One port per workstream.** The app owns its own subdomains for tenants; the workstream cannot
   also live in a subdomain. Wildcard DNS, where needed, is the app's, not the workstream's.

## Consequences

- The old `SandboxProvider` five methods are not needed: `Golden`/`Bench` in `@autotelic/board/provider`
  answer with `read`/`reconcile`/`delete` and a handle.
- A worktree on the host is no longer the place work happens; the host mirror is git.
- The 64 MiB snapshot filesystem budget is a bench default, not a tuning step.
- A benchmark that claims a hosted backend is equivalent must measure its cold boot and its fork,
  not reuse the local numbers.
