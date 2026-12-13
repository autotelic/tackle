# Bench image

A bench is a repo, a database, a cache, an app and one published port in a microVM. This
directory is the image that turns a stock `node:26.13.0-bookworm` into that place:
PostgreSQL 17, Redis, supervisord and the front door. The repo itself is cloned at bench
creation, not baked.

`docs/bench.md` is the design note. This file is the operator's contract.

## Build

The image has two architectures because the two hosts want different machine types. Build
from the repository root, and name the platform rather than relying on the builder's default:

```sh
docker build --platform linux/amd64 -f benches/Dockerfile -t tackle-bench:amd64 .
docker build --platform linux/arm64 -f benches/Dockerfile -t tackle-bench:arm64 .
```

Archil and E2B require `linux/amd64`. The Mac is `linux/arm64`. A successful `docker build`
is not proof the app will run: if the app has native modules, they must be installed for
the target platform, which is why the image installs dependencies at creation time rather
than baking `node_modules`.

The stack names an image; msb boots from its own store. Build and load the Mac image in one step:

```sh
scripts/bench-image-build.sh arm64 bench:shakti-node26
```

Add `--smoke` to boot the loaded image once and run the base `bench-smoke` (the image alone, no
repo) before the build is called good:

```sh
scripts/bench-image-build.sh arm64 bench:shakti-node26 --smoke
```

A failing base smoke fails the build (non-zero exit). Without `--smoke` the script only builds
and loads; that is the default and is unchanged.

Docker is the builder, not the runtime: the `Golden` resource creates the sandbox from the image
once msb has it. Use `amd64` only for a remote host that requires it.

## Creation, seed, then boot

The image's only command is supervisord. Creation is a separate prepare phase, run before
the first boot:

1. start the image with the runtime's shell instead of its CMD (for example
   `--entrypoint /bin/sh` plus `sleep infinity`);
2. clone the repo at `/repo` and check out the bench's base commit;
3. `pnpm install --frozen-lockfile --store-dir /store`. The image ships a pnpm line, but a
   repo's own `packageManager` field makes pnpm switch to that version at creation time, so
   the effective pnpm is the repo's. A repo with unapproved build scripts fails here
   (`ERR_PNPM_IGNORED_BUILDS`) until it lists them under `ignoredBuiltDependencies` (or
   approves them) — the creation step must not assume a clean install;
4. write `/etc/bench/env.sh` from the project's `env` map, mode 0600, using
   `env.sh.example` as the contract. The values come from the host environment: a project
   names `DATABASE_URL`, `REDIS_URL`, `FASDENTIFY_DOMAIN` and the KEK/session/OAuth
   variables, and carries no value of its own. `CONSTRAINT_PORT` is not a project entry;
   the provider adds it from the leased port;
5. run `/usr/local/bin/bench-seed` with `BENCH_DUMP` and `BENCH_SEED=1` for a new bench.
   `DATABASE_URL` names the workstream's `factory_<slug>` database, and the KEK must match
   the key the dump was seeded under;
6. boot the supervisor. The golden is warm — process and data — when it is snapshotted.

A fork of that snapshot is the normal wake. It inherits the golden's running processes
(supervisor, Postgres, Redis, app and front door) and its seeded database; a fork does not
run `boot`. The host still rewrites `/etc/bench/env.sh` and re-runs `bench-seed` so the
fork's OAuth redirect URIs follow its own leased port. The bench `env` omits
`BENCH_SEED`/`BENCH_DUMP`, so that pass does not re-seed the application rows.

The measured numbers are the rationale for the rest of this file: a snapshot takes ~0.3s
and a fork ~1.1s, so waking is cheap enough to be ordinary, while an app cold boot is ~33s.
The difference is why the published port cannot belong to the app. Even the 1.1s fork would
be an outage if the listener went away with the process, and the 33s fallback would be a
long one; the front door is what turns all three cases into "the port is up, the app is
catching up".

## Boot contract

supervisord is the one command a bench runs:

```sh
/usr/bin/supervisord -c /etc/supervisor/supervisord.conf -n
```

That is the image's CMD, which stays in the foreground. The stack's boot command is the same
program without `-n`, because `msb exec` returns when the command does and supervisord
daemonizes. A golden must actually run this boot: a fork inherits the golden's supervisor,
so a golden that never booted leaves its fork with nothing running.

It starts, in priority order, Postgres (5433), Redis (6379), the app (`tsx ./index.ts`) and
the front door (8080). Every program is `autorestart=true`; an app crash is a restart, not
a dead bench. Logs land in `/var/log/bench/*.log`.

## Port contract

One port is published: **8080**. The front door listens there and forwards to the app on
`127.0.0.1:3000`. Postgres and Redis bind loopback inside the sandbox and must never be
published. The app's `PORT` is 3000; the outside world's port is 8080, or the workstream's
leased port, which the provider records as `CONSTRAINT_PORT` when it writes the environment
file. The project declares the workstream's port (`hostPort`); it never sets
`CONSTRAINT_PORT` itself.

The front door does not exit when the app is down. It accepts a connection, connects
upstream, pipes both directions, and destroys the peer on close. Connections attempted
during an app restart are refused and logged; they are not queued. That is what keeps the
published port stable across the ~33s cold boot and across every supervisor restart.

## Seed, port and redirect URIs

`bench-seed` is idempotent. It sources `/etc/bench/env.sh`, so the project's `env` must
supply `DATABASE_URL`, `REDIS_URL`, `FASDENTIFY_DOMAIN` and the KEK/session/OAuth names;
`CONSTRAINT_PORT` is the provider's, not the project's.

- starts the cluster with `pg_ctlcluster` only when `pg_isready` says it is not running, and
  stops that cluster again before exiting so a snapshot never carries a live postmaster;
- creates the database named by `DATABASE_URL` (`factory_<slug>`) only when absent. A fork
  inherits the golden's cluster, so this is a no-op there;
- runs `pnpm db:migrate`;
- restores `$BENCH_DUMP` with PG 17's `pg_restore --no-owner --no-privileges --clean
  --if-exists`, once per dump identity (the dump is a whole state; migrations have already
  made its schema, so the restore replaces rather than collides). The golden carries the
  dump; a fork's env omits `BENCH_DUMP`, so it keeps the inherited data;
- runs `pnpm db:seed` only when `BENCH_SEED=1`. The golden sets it; the bench env does not,
  so re-running the seed on a fork does not replay application rows;
- rewrites `authorize_client_redirect_uri.redirect_uri` from `:3000` to
  `:$CONSTRAINT_PORT`.

The last step is the coupling that makes OAuth work. The captured rows were written when
the app was reached on `:3000`. A browser sent to `:3000` after creation would hit no
published port. `CONSTRAINT_PORT` is the port the outside world actually uses, so the
rewrite is part of seeding, not a manual fix-up after the first login fails.

Changing a bench's published port means running `bench-seed` again with the new
`CONSTRAINT_PORT`; the update is idempotent.

## Validate without Docker

```sh
node --check benches/frontdoor.js
sh -n benches/seed.sh
pnpm exec oxfmt --check benches
```

If supervisor is installed, `supervisord -c benches/supervisord.conf -n` is not a dry parse
— it would try to start the programs on the host. Parse it instead with
`python3 -c 'import configparser,sys; c=configparser.ConfigParser(); c.read("benches/supervisord.conf"); print(c.sections())'`
(or run the real parse inside the built image). On a machine without supervisor, report
that the file was not parsed by supervisor rather than pretending it was.

## Files

| file               | role                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `frontdoor.js`     | the one published port; survives app restarts                       |
| `supervisord.conf` | the four programs, in start order, logs under `/var/log/bench`      |
| `env.sh.example`   | the environment contract, all values leased at creation             |
| `seed.sh`          | idempotent database creation, migrate, dump, seed, redirect rewrite |
| `Dockerfile`       | Node 26 + PG 17 + Redis + supervisor + pnpm, one command            |

## Smoke

The image ships `bench-smoke`. It answers one question: can this image run a repo's gates at
all? Run it after the repo's install, not during the build:

```sh
msb exec <bench> -- bench-smoke /repo
```

The base form (no `/repo`) is the image-only check; `scripts/bench-image-build.sh --smoke` runs
it against the freshly loaded image so a broken image never reaches a stack.

A missing optional tool (`jig`, `joggle`, `cutlist`) is a skip; a base tool that exists but
crashes is a failure. The script also records the known guest caveat: a repo's `jsPlugins`
can abort `oxlint` inside the microVM, so the full lint gate runs host-side until that is
fixed.
