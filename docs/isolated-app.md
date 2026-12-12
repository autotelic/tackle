# An isolated app, and what "healthy" has to mean

> Recorded from Ted's list on 2026-12-09, in the order each item cost us passes. Every item is
> the same defect class the receipts had all evening: **"healthy" meaning something weaker than
> what the user needs.** An isolated instance is only healthy when the thing the user would do
> — connect, open the page, attach to the log — is what was proven.

## 1. Pin the container engine, and name it

This machine runs **colima**. The shell exports
`DOCKER_HOST=unix:///…/podman/podman-machine-default-api.sock` (podman, dead), so a plain `docker`
fails while colima is healthy. Two streams lost passes to _"Cannot connect to the Docker daemon"_
without the message naming **which** daemon.

- Pin explicitly: `DOCKER_CONTEXT=colima`, or unset `DOCKER_HOST` for the child.
- Say which engine answered (`docker context show` + the engine version) in anything that claims a
  runtime is up.
- The factory already strips `DOCKER_HOST` from a pass's environment and checks `docker info`
  before a pass on a workstream with a reserved database port; an isolated instance must do both
  for itself.

## 2. Host reachability is not container health

`docker ps` shows `shakti-test-shakti-test-1` healthy and `docker port` shows `0.0.0.0:5433`,
while `nc 127.0.0.1 5433` is refused and the reset script gets `ECONNREFUSED` — colima's publish
is broken from the host.

- Prove reachability with a **connection from the host** (`psql`, `nc -z` with a timeout), not
  with `docker ps`.
- When it fails, say which half failed: _"container up, host connection refused on 5433"_ is a
  different message from _"container down"_, and the fix is different too.

## 3. The app must answer on the port it claims

`index.ts:44` passes `-p $PORT` only outside development, so a dev server binds its own default and
the reserved `ports` block is decorative (PR #1968 fixes it).

- Health is a **response on the reserved port** (`/health` or the app's root), not a process that
  started.
- Until #1968 lands, an instance that cannot bind the reserved port must say so rather than
  report healthy on a different one.

## 4. Servers live in tmux, one session per workstream

Per Ted: `pnpm dev:tmux:start` / `:stop`, one session per workstream, never a bare background
process. **A dev server you cannot attach to is a server you cannot read.**

- The instance owns the session name and says how to attach (`tmux attach -t <name>`).
- Teardown kills the session; a process detached from its session is unowned.

## 5. One tree per writer

A chief and a pass share one worktree today; `strictDirty` is the guard until per-pass worktrees
exist. Two refinements learned the hard way:

- **exclude generated families** from the dirty check (`tools/ui-catalog/`, `docs/policy-snapshots/`,
  `pnpm-lock.yaml`, `.treadle/`, `.joggle/`), so a test run's output cannot refuse a pass;
- **do not exclude `dist/` or `coverage/`** — plumb commits its `dist`, and a change there is real
  work. A repo that generates them should gitignore them; that is a repo decision, not a kernel
  one.

## 6. Generate the environment, never borrow one

`doppler secrets --project forestbuilder` answers _"Could not find requested project"_ for this
CLI, so no stream can boot the app from committed config. A local instance needs **valid** values,
not production ones.

- Generate the KEK and session secrets for the instance.
- Point `DATABASE_URL` at the instance's own container and port.
- Never read another workstream's env; an instance that shares a database is not isolated.

## 6a. The key is part of the fixture, and one database per instance

A boot that answers `/health` while every encrypted column is unreadable is running, not ready.
The measured case: the tour died on a **KEK mismatch** — the test database's encrypted columns are
seeded under a deterministic test key (`sha256("test-seed-shakti-v2")`), the first boot generated a
random `B64_KEY_ENCRYPTION_KEY` and re-keyed the data, and rotating `.env` to the test key
afterwards could not help because the rows were already keyed differently. Every later datakey
read failed with `ERR_OSSL_BAD_DECRYPT`; `dev:generate-token` never produced a token.

Two guarantees follow, and neither is optional:

1. **KEK parity with the seed.** The generator derives the app's key exactly as the seed script
   does — never random — and the instance refuses to boot when app and database disagree. A silent
   re-key turns a fixture into a different fixture, and every command after it decrypts rubbish.
2. **One database per instance.** With every stream pointed at the same server, an instance can only
   fix its own key by resetting a database four other streams are using. A per-instance database
   name, created and seeded by the same script, removes the whole class.

Two rules for the field itself, learned by nearly setting it: **a probe is a witness, not an
aspiration** — it is entered only after it has been seen to succeed once, because an unset probe is
honest ("unknown, not ready") and a probe that fires on the wrong failure is a wall; and **a command
that exits 1 in a worktree that answers on its port is evidence about the fixture even when it is
not yet a probe.** The second is how the fourth witness was measured: `pnpm dev:curl /api/users/me`
exited 1 against a live 3200 in a worktree whose auth pairing was still broken.
The rule underneath both: **health is not readiness.** A port that answers and a process that is
up are properties of the machine; readiness is that the thing the pass was started for can be done.
Where a fixture declares a port, the pass also needs to know what the app must be able to do through
it — and the failure above is why `200 OK` is not an answer.

A fourth witness, same night: **an app on a non-default port needs the port in the tenant's
`authDomain`.** The dev-token issuer is compared against `new URL(tenant.authDomain).host`, and
`URL.host` includes the port — but the tenant row is seeded from `APP_DOMAIN`, so a seed run without
a port stored `app.auth.shaktitrees.localhost` while the issuer said `…:3200`. Every request 401'd,
and a five-row persona matrix answered the same code to five different questions.

The fifth witness, and the one that makes the rule unavoidable: **the dev request must name the port
it is served on.** `origin` is built as protocol + `request.headers.host`, and `isTenantIssuer`
compares `new URL(authDomain).host` — so a request with `Host: app.shaktitrees.localhost` against an
app on 3200 yields an origin **without** the port, and every token reports "Unknown token issuer". With
`Host: app.shaktitrees.localhost:3200` it verifies. The token, the tenant row and the Host header must
agree on host:port, and each was derived separately.
The rule under it: **every value that is compared for equality must be derived from one source.**
Deriving the issuer from config was not enough, because the other side of the comparison came from
a seed that read a different variable. Same shape as the KEK (data keyed under one key, app reading
with another) and the redis fallback (an instance that believes it owns a port it does not).

So setup asserts the **pairing**, not each side: one command that mints a token for a persona and
calls one authorized route, refusing the boot when it 401s. That is the readiness probe with teeth — the `fixture.probe` field exists for exactly this command,
and **this one command would have caught three of the five isolation defects found tonight**: the KEK,
the `authDomain` seed and the unnamed port in the Host header. A rule invites an argument; a count of
three out of five does not.

## 6b. Every port it binds is its own, and a bind failure refuses the boot

The compose file ignored `REDIS_PORT`, tried to bind 6380 — already allocated to another stream —
and silently used the SHARED redis instead of its own. The instance believed it was isolated, was
attached to someone else's service, and would have noticed only when two passes disagreed about
the contents. **A silent fallback to another stream's service is the same lie as a silent re-key.**

So: every port in the compose file is a declared, per-instance value, and a bind failure refuses
the boot rather than falling back. An instance whose port is taken is an instance that must be
diagnosed, not one that quietly joins its neighbour.

The same rule reaches generated artefacts. `scripts/generateDevToken.ts` hard-coded the issuer to
port 3000, so a token minted for an instance on 3200 was rejected 401 by that instance — the token
was valid and addressed someone else. **Anything that names a host or port in a generated artefact
must come from the instance, not from a constant**; where a default is needed, derive it from
config and keep today's literal as the default, so nothing changes for a caller that has not set
one.

## 7. Name it, and make teardown idempotent

Every isolated instance needs a name, a port, a container set and a teardown that can run twice.
The failure we hit repeatedly is a previous instance still holding a port (`:3000` held by a
different clone) with nobody able to say whose it was.

- The name derives from the workstream id, so two workstreams cannot collide by construction.
- Teardown is idempotent and reports what it found, including instances it did not start.
- A port already held names its holder, or the next reader learns nothing.

## What exists today, and what the work is

`factory up --id <ws> --service <field>=<command> [--health <path>]` already reserves the port
block, exports `PORT` / `CONSTRAINT_PORT` / `PORT_<FIELD>`, health-checks, records pids and logs,
and `factory down` stops them. What it does not do is the seven things above: it reports the
health of a _process_, not of a _connection_, an _answer on the reserved port_, or an _attachable
session_. Those are the requirements this document states, and the gap between them and `up` is
the work.
