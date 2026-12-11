import { Data } from "effect"
import type { Backend } from "./spec.ts"

/** A backend named by a bench but not implemented by any engine. */
export class UnsupportedBackend extends Data.TaggedError("UnsupportedBackend")<{
  readonly backend: Backend
}> {}

/** A hosted provider refused or failed an operation. */
export class HostedError extends Data.TaggedError("HostedError")<{
  readonly message: string
}> {}
