export * from "./spec.ts"
export * from "./config.ts"
export * from "./msb.ts"
export * from "./ports.ts"
export * from "./env.ts"
export * from "./preview.ts"
export * from "./capability.ts"
export * from "./bench.ts"
export * from "./pool.ts"
export * from "./environment.ts"
export * from "./kernel.ts"
export * from "./golden.ts"
export * from "./conversation.ts"
export * from "./session.ts"
export * from "./backends.ts"
export * from "./hosted.ts"
export * from "./e2b.ts"
export * from "./errors.ts"
export * from "./proxy.ts"
export * from "./routes.ts"
export * from "./stack.ts"
export * from "./dns.ts"
export * from "./macbook.ts"
export * from "./models.ts"

import { Layer } from "effect"
import { BenchProviderWith } from "./backends.ts"
import { BenchPoolProvider } from "./pool.ts"
import { EnvironmentProvider } from "./environment.ts"
import { KernelProvider } from "./kernel.ts"
import { ConversationProvider } from "./conversation.ts"
import { MacbookProvider } from "./macbook.ts"
import { ModelsProvider } from "./models.ts"
import { GoldenProvider } from "./golden.ts"
import { engines } from "./backends.ts"
import type { Msb } from "./msb.ts"

/** Every provider a stack composes, once per machine. */
export const providers = (input: {
  readonly msb: Msb
  readonly archil?: import("./hosted.ts").HostedClient | undefined
  readonly e2b?: import("./hosted.ts").HostedClient | undefined
}) =>
  Layer.mergeAll(
    BenchProviderWith(engines(input)),
    BenchPoolProvider(input.msb),
    EnvironmentProvider(input.msb),
    KernelProvider(),
    GoldenProvider(input.msb),
    ConversationProvider(),
    MacbookProvider(),
    ModelsProvider(),
  )
