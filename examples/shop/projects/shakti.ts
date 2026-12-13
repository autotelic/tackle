/**
 * Shakti: the forestbuilder app, its warm golden and one workstream.
 *
 * The resource names are the ones the operator already runs — `shakti-golden` and `perms-1862` —
 * so a control repo re-deploy adopts the existing sandbox instead of creating a second one.
 */

import * as Effect from "effect/Effect"
import { Bench, Conversation, Golden, leasePort } from "@autotelic/board/provider"

const repo = {
  url: "github.com/Shakti-Reforestation/forestbuilder",
  sha: "55aa5293a",
} as const

/**
 * One app value, read from the host environment by name.
 *
 * The control repo carries no secret and invents no credential: a missing name fails here,
 * before a sandbox exists, rather than reaching `/etc/bench/env.sh` as an empty string.
 */
const hostEnv = (name: string): string => {
  const value = process.env[name]
  if (value === undefined || value === "")
    throw new Error("shakti: " + name + " is not set in the host environment")
  return value
}

/**
 * The app's environment. `CONSTRAINT_PORT` is deliberately absent: the provider injects it
 * from the leased port. `DATABASE_URL` must name the workstream's `factory_<slug>` database
 * and must be the same for the golden and every fork — a fork inherits the golden's Postgres
 * data, so a new name or a different KEK would seed an empty, undecryptable database.
 */
const appEnv = (): Readonly<Record<string, string>> => ({
  DATABASE_URL: hostEnv("DATABASE_URL"),
  REDIS_URL: hostEnv("REDIS_URL"),
  PORT: "3000",
  B64_KEY_ENCRYPTION_KEY: hostEnv("B64_KEY_ENCRYPTION_KEY"),
  SESSION_COOKIE_SECRET: hostEnv("SESSION_COOKIE_SECRET"),
  SESSION_COOKIE_NAME: hostEnv("SESSION_COOKIE_NAME"),
  SESSION_COOKIE_DOMAIN: hostEnv("SESSION_COOKIE_DOMAIN"),
  SIGNING_SECRET: hostEnv("SIGNING_SECRET"),
  JWT_SIGNING_ALGORITHM: hostEnv("JWT_SIGNING_ALGORITHM"),
  FASDENTIFY_DOMAIN: hostEnv("FASDENTIFY_DOMAIN"),
  GCS_BUCKET: hostEnv("GCS_BUCKET"),
})

export const shakti = (input: { readonly domain: string; readonly home: string }) =>
  Effect.gen(function* () {
    // A port belongs to the machine and the workstream, not to the declaration.
    const leased = yield* Effect.promise(() =>
      leasePort({ home: input.home, id: "perms-1862", range: { start: 32100, end: 32200 } }),
    )
    const env = appEnv()
    // The golden is the one warm artifact: install, seed, then boot the supervisor. A fork
    // inherits the running supervisor and the seeded database, so the app must be up here.
    // BENCH_SEED/BENCH_DUMP are creation controls, not app config: the golden seeds once,
    // and a fork's bench env (below) omits them so its seed only follows the redirect URIs.
    const dump = process.env["BENCH_DUMP"]
    const goldenEnv = {
      ...env,
      BENCH_SEED: "1",
      ...(dump === undefined || dump === "" ? {} : { BENCH_DUMP: dump }),
    }
    const golden = yield* Golden("shakti", {
      id: "shakti-golden",
      backend: "local",
      arch: "arm64",
      image: "bench:shakti-node26",
      repo,
      install: ["pnpm install --frozen-lockfile --store-dir /store"],
      seed: ["bench-seed"],
      boot: ["supervisord -c /etc/supervisor/supervisord.conf"],
      frontDoor: { guestPort: 8080, appPort: 3000 },
      env: goldenEnv,
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
      domain: input.domain,
    })

    // One durable workstream: a fork of the golden on its own host port.
    const workstream = yield* Bench("perms-1862", {
      id: "perms-1862",
      golden: golden.id,
      image: "bench:shakti-node26",
      repo,
      backend: "local",
      arch: "arm64",
      hostPort: leased.port,
      domain: input.domain,
      install: ["pnpm install --frozen-lockfile --store-dir /store"],
      seed: ["bench-seed"],
      frontDoor: { guestPort: 8080, appPort: 3000 },
      env,
      resources: { cpus: 2, memoryMib: 1536 },
      snapshots: { maxFilesystemStateMib: 64 },
    })

    // The mind is a record, not a process: the kernel opens the session that reads it.
    const chief = yield* Conversation("perms-1862/chief", {
      id: "perms-1862/chief",
      workstream: "perms-1862",
      role: "chief",
      harness: "pi",
    })

    return { golden, workstream, chief }
  })
