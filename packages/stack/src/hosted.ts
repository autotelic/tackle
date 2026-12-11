import { Effect } from "effect"
import type { BenchAttributes } from "./bench.ts"
import { factoryHome } from "./config.ts"
import type { BenchEngine } from "./backends.ts"
import { HostedError } from "./errors.ts"
import type { Backend, BenchProps } from "./spec.ts"

/**
 * A hosted backend, behind the same engine interface as local.
 *
 * The client is the only thing a provider-specific package has to implement: create a sandbox
 * from a template, find it by key, run a command and delete it. The engine maps it to the two
 * verbs the stack needs. No SDK is imported here on purpose — the seam is the format.
 */

export interface HostedSandbox {
  readonly id: string
  readonly url: string
  readonly exec: (
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<
    { readonly code: number; readonly stdout: string; readonly stderr: string },
    HostedError
  >
  readonly stop: Effect.Effect<void, HostedError>
}

export interface HostedClient {
  readonly create: (input: {
    readonly key: string
    readonly template: string
    readonly arch: "arm64" | "amd64"
  }) => Effect.Effect<HostedSandbox, HostedError>
  readonly find: (key: string) => Effect.Effect<HostedSandbox | undefined, HostedError>
}

export const hostedEngine = (backend: Backend, client: HostedClient): BenchEngine => ({
  read: (spec) =>
    client.find(spec.id).pipe(
      Effect.map((sandbox) =>
        sandbox === undefined
          ? undefined
          : ({
              id: spec.id,
              backend,
              status: "Running",
              hostPort: 443,
              url: sandbox.url,
              home: spec.home ?? factoryHome(),
            } satisfies BenchAttributes),
      ),
    ),

  ensure: (spec) =>
    Effect.gen(function* () {
      const existing = yield* client.find(spec.id)
      const sandbox =
        existing ??
        (yield* client.create({
          key: spec.id,
          template: spec.image,
          arch: spec.arch,
        }))
      return {
        id: spec.id,
        backend,
        status: "Running",
        hostPort: 443,
        url: sandbox.url,
        home: spec.home ?? factoryHome(),
      } satisfies BenchAttributes
    }),

  retain: (attributes) =>
    Effect.gen(function* () {
      const sandbox = yield* client.find(attributes.id)
      if (sandbox !== undefined) yield* sandbox.stop
    }),
})
