/**
 * The control repo.
 *
 * It names projects and workstreams; it never contains application code, secret values, or a
 * checkout. The machine facts live in `machines/macbook.ts`, the kernel composition in `infra.ts`,
 * and each project in `projects/`. `alchemy deploy` converges the world.
 *
 * Run it from this directory with the workspace built:
 *   pnpm --filter @autotelic/stack build
 *   node --conditions=development alchemy.run.ts
 */

import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import { Macbook } from "@autotelic/stack"
import { macbook, providerLayers } from "./infra.ts"
import { shakti } from "./projects/shakti.ts"
import { tackle } from "./projects/tackle.ts"

export default Alchemy.Stack(
  "tackle",
  {
    providers: providerLayers,
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    // The Mac host first: the proxy it starts reads the routes the benches write below.
    const mac = yield* Macbook("macbook", macbook)

    // Each project declares its own golden, workstream and chief; this module only composes.
    const shop = yield* shakti({ domain: mac.domain })
    const home = yield* tackle()

    return {
      preview: shop.workstream.url,
      host: { proxy: mac.proxy, dns: mac.dns, resolver: mac.resolver },
      workstreams: {
        shakti: {
          golden: shop.golden.id,
          bench: shop.workstream.id,
          chief: shop.chief.id,
        },
        tackle: {
          golden: home.golden.id,
          bench: home.workstream.id,
          chief: home.chief.id,
        },
      },
    }
  }),
)
