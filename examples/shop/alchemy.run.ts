/**
 * The control repo.
 *
 * It names projects and workstreams; it never contains application code, secret values, or a
 * checkout. Machine facts live in `machines/`, the kernel composition in `infra.ts`, and each
 * project in `projects/`. `alchemy deploy` converges the world.
 *
 * Run it from this directory with the workspace built:
 *   pnpm --filter @autotelic/board build
 *   node --conditions=development alchemy.run.ts
 */

import * as Effect from "effect/Effect"
import { localState, Macbook, providers, Stack } from "@autotelic/board/provider"
import { e2b, host, macbook, msb } from "./infra.ts"
import { shakti } from "./projects/shakti.ts"
import { tackle } from "./projects/tackle.ts"

export default Stack(
  "tackle",
  {
    providers: providers({ msb, e2b }),
    state: localState(),
  },
  Effect.gen(function* () {
    // The Mac host first: the proxy it starts reads the routes the benches write below.
    const mac = yield* Macbook("macbook", macbook)

    // Each project declares its own golden, workstream and chief; this module only composes.
    const shop = yield* shakti({ domain: host.domain, home: host.home })
    const framework = yield* tackle({ home: host.home })

    return {
      shakti: { preview: shop.workstream.url, chief: shop.chief.id },
      tackle: { chief: framework.chief.id },
    }
  }),
)
