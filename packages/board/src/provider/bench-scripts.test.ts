import { readFileSync } from "node:fs"
import { expect, test } from "vitest"

/**
 * The bench image's shell contract, pinned to what a fresh microVM proved.
 *
 * These are not style checks. Each one is a defect a live `node:26` bench surfaced: an
 * environment that reached no child, a restore that collided with its own migrations, a
 * postmaster frozen into the snapshot, and a cache reachable off loopback. The scripts are
 * fixtures — the image copies them verbatim — so a regression is a rewritten line here.
 */

const bench = (name: string): string =>
  readFileSync(new URL("../../../../benches/" + name, import.meta.url), "utf8")

test("seed.sh exports the environment contract instead of setting shell variables", () => {
  const seed = bench("seed.sh")
  expect(seed).toMatch(/set -a\n(?:\s*#[^\n]*\n)*\s*\.\s+\/etc\/bench\/env\.sh\n\s*set \+a/)
})

test("seed.sh restores a dump over the migrated schema", () => {
  const seed = bench("seed.sh")
  const restore = /pg_restore[^\n]*(?:\\\n[^\n]*)*/.exec(seed)?.[0] ?? ""
  expect(restore).toContain("--clean")
  expect(restore).toContain("--if-exists")
})

test("seed.sh stops the cluster it started so a snapshot has no live postmaster", () => {
  const seed = bench("seed.sh")
  expect(seed).toContain("started_cluster=1")
  expect(seed).toMatch(/if \[ "\$started_cluster" = "1" \]; then\n\s+say "stopping/)
})

test("the supervised app sources the environment with set -a", () => {
  expect(bench("supervisord.conf")).toContain(
    'command=/bin/sh -c "set -a; . /etc/bench/env.sh; set +a;',
  )
})

test("redis binds loopback inside the sandbox", () => {
  const redis = /\[program:redis\][\s\S]*?command=(.*)/.exec(bench("supervisord.conf"))?.[1] ?? ""
  expect(redis).toContain("--bind 127.0.0.1 -::1")
})
