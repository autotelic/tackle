# syntax=docker/dockerfile:1
#
# The bench image: Node, PostgreSQL 17, Redis and supervisord, with the front door as the
# only thing published. The repo is NOT baked in; the host clones it at bench creation and
# installs dependencies from the committed lockfile:
#
#   pnpm install --frozen-lockfile --store-dir /store
#
# Build from the repository root, selecting the target architecture explicitly:
#
#   docker build --platform linux/amd64 -f benches/Dockerfile -t tackle-bench:amd64 .
#   docker build --platform linux/arm64 -f benches/Dockerfile -t tackle-bench:arm64 .
#
# linux/amd64 is what Archil and E2B require; linux/arm64 is the Mac. Build each on its own
# architecture (or under emulation only when there is no alternative): the gate is whether
# the app's native modules match the target, not whether the image happens to start.
#
# The image has no entrypoint script and no "start" wrapper. supervisord is the one command
# a bench runs; everything else is a program it owns.

FROM node:26.13.0-bookworm

ENV DEBIAN_FRONTEND=noninteractive

# PostgreSQL 17 comes from PGDG, not Debian 12's default 15. The captured dump is a custom
# archive with header version 1.16; the PostgreSQL 17 client reads it, Debian 12's 15 does
# not, and the dump header cannot be rewritten in place. Matching client and server is not
# a preference here.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && printf '%s\n' \
    "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-17 redis-server supervisor git \
  && rm -rf /var/lib/apt/lists/*

# The Debian package normally creates the "main" cluster. Make that explicit for layers
# where postinst skipped it (for example under a policy-rc.d that blocks service starts).
RUN if [ ! -d /var/lib/postgresql/17/main ]; then pg_createcluster 17 main; fi

# Seed and supervisord must agree on the cluster's port, so the cluster file carries 5433
# as well as the command line. Local and loopback connections are trusted because the
# sandbox is single-tenant and only 8080 is ever published; nothing outside the sandbox can
# reach these sockets.
RUN printf '%s\n' \
      "" \
      "# Bench: the app reaches Postgres on the private loopback only." \
      "port = 5433" \
      "unix_socket_directories = '/var/run/postgresql'" \
      >> /etc/postgresql/17/main/postgresql.conf \
  && printf '%s\n' \
      "local all all trust" \
      "host all all 127.0.0.1/32 trust" \
      "host all all ::1/128 trust" \
      > /etc/postgresql/17/main/pg_hba.conf

# The image ships a pnpm, but a repo's `packageManager` field makes pnpm switch to that
# version at creation, so the repo's pin — not this one — is what installs dependencies.
# The version here only has to be new enough to read the lockfile and perform that switch.
RUN npm install --global pnpm@12.16.1 \
  && pnpm --version

COPY benches/frontdoor.js /usr/local/bin/frontdoor
COPY benches/supervisord.conf /etc/supervisor/conf.d/bench.conf
COPY benches/seed.sh /usr/local/bin/bench-seed
COPY benches/smoke.sh /usr/local/bin/bench-smoke

RUN chmod 0755 /usr/local/bin/frontdoor /usr/local/bin/bench-seed /usr/local/bin/bench-smoke \
  && install -d /etc/bench /var/log/bench /var/lib/bench /repo /store \
  && install -d -o postgres -g postgres /var/run/postgresql

EXPOSE 8080

# The boot contract. The repo arrives under /repo and /etc/bench/env.sh is written by the
# host before this runs; a missing env file makes the app retry, not the container exit.
CMD ["/usr/bin/supervisord", "-c", "/etc/supervisor/supervisord.conf", "-n"]
