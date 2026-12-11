/**
 * The on-Mac smoke: one bench from the prepared snapshot, one route, one request.
 *
 * Run with:
 *   node --conditions=development examples/shop/smoke.ts
 * then:
 *   curl -sk --resolve app.apps.test:32100:127.0.0.1 https://app.apps.test:32100/ -D -
 *
 * It forks/restores `bench-v1` (a node:26 bench with postgres, redis, the app and the front door),
 * boots supervisor, and writes the route the proxy would read.
 */
import { Effect } from "effect"
import {
  ensureBench,
  makeMsb,
  msbRunner,
  recordOf,
  removeRoute,
  upsertRoute,
} from "@autotelic/board/provider"

const msb = makeMsb({ runner: msbRunner() })
const id = "stack-smoke"

if (process.argv.includes("--down")) {
  await Effect.runPromise(msb.remove(id).pipe(Effect.catch(() => Effect.void)))
  await removeRoute(id)
  console.log("removed " + id)
  process.exit(0)
}

const attributes = await Effect.runPromise(
  ensureBench(msb, {
    id,
    golden: "bench-v1",
    image: "bench-v1",
    repo: { url: "file:///Users/togmund/autotelic/shakti-v2", sha: "55aa5293a" },
    backend: "local",
    arch: "arm64",
    hostPort: 32100,
    domain: "app.apps.test",
    boot: ["supervisord -c /etc/supervisor/supervisord.conf"],
    frontDoor: { guestPort: 8080, appPort: 3000 },
    resources: { cpus: 2, memoryMib: 1500 },
    snapshots: { maxFilesystemStateMib: 64 },
  }),
)

const route = recordOf({
  id,
  backend: "local",
  preview: { kind: "hostPort", host: "app.apps.test", port: attributes.hostPort },
})
if (route !== undefined) await upsertRoute(route)

console.log(JSON.stringify({ attributes, route }, null, 2))
console.log("")
console.log("curl -sk --resolve app.apps.test:32100:127.0.0.1 https://app.apps.test:32100/ -D -")
