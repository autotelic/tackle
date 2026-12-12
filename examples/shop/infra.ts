/**
 * The machine and the kernel, composed once per control repo.
 *
 * `@autotelic/board/provider` has no `Kernel` resource yet: what the kernel needs today is the `msb`
 * client and the provider layers `providers()` builds from it. That composition lives here so
 * `alchemy.run.ts` stays a declaration of projects, not a wiring diagram.
 */

import { e2bClient, makeMsb, msbRunner, providers } from "@autotelic/board/provider"
import { address, host, macbook } from "./machines/macbook.ts"

export const msb = makeMsb({ runner: msbRunner() })

// A hosted backend is a client, not a branch: present when the key is.
export const e2b = process.env["E2B_API_KEY"] === undefined ? undefined : e2bClient()

/**
 * The four provider layers the stack composes: Bench, Golden, Conversation, Macbook.
 * A hosted client that is absent leaves its backend a typed refusal, never a local fallback.
 */
export const providerLayers = providers({ msb, e2b })

export { address, host, macbook }
