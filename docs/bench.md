# The bench image

Status: **validated by hand in a microsandbox (msb) microVM; reproducible from `benches/`.**
The artifacts are `benches/Dockerfile`, `benches/supervisord.conf`, `benches/frontdoor.js`,
`benches/seed.sh` and `benches/env.sh.example`. `benches/README.md` is the operator's
contract; this is the reasoning behind it.

## The shape

The image is a stock `node:26.13.0-bookworm` plus four decisions:

| path                                | what it is                                                |
| ----------------------------------- | --------------------------------------------------------- |
| `/usr/local/bin/frontdoor`          | the only process bound to the published port              |
| `/usr/local/bin/bench-seed`         | idempotent database creation, migrate, dump, seed         |
| `/etc/supervisor/conf.d/bench.conf` | four programs, started in priority order                  |
| `/etc/bench/env.sh`                 | **not baked**; written by the host from the project's env |
| `/repo`, `/store`                   | **not baked**; cloned and installed at bench creation     |
| `/var/lib/postgresql/17/main`       | the cluster, initialized at image build                   |
| `/var/log/bench`, `/var/lib/bench`  | program logs and the dump-restored marker                 |

The repo is cloned at creation, not baked, for the same reason the secrets are: an image
that contains one bench's code cannot be the image for the next bench, and an image that
contains a working tree makes a stale artifact look like a deploy. Dependencies come from
the committed lockfile (`pnpm install --frozen-lockfile --store-dir /store`), so the image
pins the toolchain and the repo pins the packages.

supervisord is the one boot command. Its four programs start in the order the bench needs
them — Postgres, Redis, app, front door — but priority orders starts, not readiness. The
app is allowed to lose the race with Postgres; `autorestart` plus a high `startretries`
makes that a slow boot, not a crash loop. Every program logs to `/var/log/bench`.

Boot matters in both directions. The golden must run it: a fork inherits the golden's
running supervisor, so the app is up in a fork because it was already up in the golden; the
fork itself does not boot. The host still rewrites `/etc/bench/env.sh` on each fork, reading
the project's names from the host environment, and re-runs the seed so the OAuth redirect
rows follow that fork's leased port. `DATABASE_URL` names the workstream's
`factory_<slug>` database — the same name in the golden and every fork, because a fork
inherits the golden's Postgres data — and the KEK is the one the dump was seeded under, or
the inherited ciphertext cannot be read.

## One port, and a front door that survives restarts

The sandbox publishes exactly one port: **8080**. The app listens on `127.0.0.1:3000`
inside. The front door is the only thing on the published port.

It exists because the app is not the stable part. supervisord restarts the app after every
crash, every wake from a snapshot and every deploy; the app's tsx cold boot is about 33
seconds. If the front door were the app, the published port would disappear for those 33
seconds every time, and a recoverable restart would read as an outage. The requirement is
therefore narrow and absolute: **the listener must not exit when the upstream is down**.

The implementation is deliberately small:

- accept the client, connect upstream for that connection;
- do not pipe until the upstream connection exists, so the first request is not written
  into a half-open socket;
- attach error handlers to **both** sockets — a client reset and an upstream refusal are
  ordinary events, not process failures;
- on either close, destroy the other side;
- log listening and every error; never call `process.exit` for an upstream failure.

A connection accepted while the app is down is refused and logged, not queued. Queueing
would turn a 30-second restart into a client timeout the client did not ask for. The port
answers; the app catches up. The front door reconnects per connection, so the first client
after a restart reaches the new app process with no stale pipe.

## The two ports and the redirect-URI coupling

The app has an internal port (`3000`) and an external port (`CONSTRAINT_PORT`). In the
bench image the external port is 8080; behind the factory's port block it is the
workstream's leased port. The provider writes `CONSTRAINT_PORT` into the environment file
from that lease; the workstream declares `hostPort`, and a project never sets
`CONSTRAINT_PORT` itself. The app's OAuth clients were captured with redirect URIs that
name `:3000`, because that is where the app ran when the dump was taken. A browser following
such a URI after creation would be sent to a port the bench does not publish.

`bench-seed` closes the gap with one SQL update:

```sql
-- <port> is substituted with $CONSTRAINT_PORT before psql sees the statement.
UPDATE authorize_client_redirect_uri
SET redirect_uri = replace(redirect_uri, ':3000', ':<port>')
WHERE redirect_uri LIKE '%:3000%';
```

It runs after the dump and the optional seed, is idempotent, and is skipped when the table
is absent. Changing a bench's published port means re-running the seed with the new
`CONSTRAINT_PORT`; the redirect rows follow. This is why `CONSTRAINT_PORT` is part of the
environment contract and not a derived value: the app cannot discover the port the host
happens to publish, and guessing it is how OAuth starts failing after a move.

## PostgreSQL 17, because the dump says 1.16

The captured dump is a custom-format archive with header version **1.16**. PostgreSQL 17's
`pg_restore` reads it; Debian 12's default PostgreSQL 15 client does not, and the header
cannot be rewritten in place. The image therefore takes `postgresql-17` from PGDG rather
than `postgresql-15` from bookworm, and uses `/usr/lib/postgresql/17/bin/pg_restore`
explicitly.

The version is pinned in three places that must agree: the server binary in supervisord, the
client in `bench-seed`, and the cluster paths (`/var/lib/postgresql/17/main`,
`/etc/postgresql/17/main/postgresql.conf`). The cluster is initialized at image build so a
bench has a data directory to start; the private socket is `/var/run/postgresql`, the port
is 5433, and only loopback is reachable. The seed's `pg_isready` check makes
`pg_ctlcluster` a no-op when supervisord already owns the process.

## AppleDouble files break `@fastify/autoload`

A macOS tar or checkout can leave `._name` files beside every real file. These are
AppleDouble resource forks, not JavaScript: they begin with the AppleDouble magic
(`0x00051607`), not with source. `@fastify/autoload` scans a directory and imports what it
finds, so the first `._*.js` is a parse error at boot — and because autoload runs before the
server listens, the app crash-loops and the bench looks like a bad image.

Three defenses, in the order they apply:

```sh
COPYFILE_DISABLE=1 tar -C "$SRC" -czf bench.tar.gz .
tar --no-mac-metadata -xzf bench.tar.gz
find /repo -name '._*' -delete
```

`COPYFILE_DISABLE=1` stops macOS tar from **creating** the forks. `tar --no-mac-metadata`
(bsdtar, the macOS tar) stops them from being extracted when an archive already contains
them. The `find` is the belt for archives created elsewhere and for a checkout that picked
them up from a mounted macOS directory. The front door cannot save an app that never
listened; stripping is a boot prerequisite, not cosmetic cleanup.

## The snapshot budget

The sandbox config sets:

```yaml
snapshots:
  max_filesystem_state_mib: 64
```

64 MiB is the budget for the bench's **mutable** state: the dump marker, the redirect patch
once it is in Postgres, logs, and the small files a bench writes between wakes. The image,
the cloned repo and the dependency store are not the point of a snapshot; if a bench needs
more than 64 MiB of mutable root-filesystem state, that state belongs in Postgres or object
storage, where it is backed up and queryable. The cap fails the snapshot rather than
truncating it, which is the correct failure: a partial snapshot is a bench that lies about
what it will restore.

## The measured case

Measured in the validated microVM:

| operation     | time   |
| ------------- | ------ |
| app cold boot | ~33 s  |
| fork          | ~1.1 s |
| snapshot      | ~0.3 s |

These numbers decide the design. A snapshot is cheap enough to take on the wake path, and a
fork is roughly thirty times faster than a cold boot, so the normal wake is a fork, not a
restart. But even 1.1 seconds is an outage if the published port goes with the app, and a
cold boot is still the fallback when no snapshot is available. The front door is what makes
either path invisible to the client; the small snapshot budget is what keeps the fork
cheap; the seed and redirect rewrite are what make the restored database usable without a
human. Removing any one of the three turns a wake into a repair.
