import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import {
  OpenCodeError,
  Storage,
  type Host,
  type HostOptions,
  type InstanceStorage,
} from "@alchemy.run/opencode"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

/**
 * OpenCode's sessions on this machine, one SQLite file per workstream.
 *
 * `@alchemy.run/opencode` ships the storage interface and one implementation for a Durable
 * Object. This is the other runtime: `@opencode/sdk` embeds the host in the Node process, so
 * the instance id is the workstream and the Durable Object's table prefixing is unnecessary
 * (the file is private).
 *
 * Two facts from the probe drive the shape:
 * - `database.path` is honored exactly, but its parent directory is not created — `create`
 *   fails with ENOENT, so the directory is made before `open`.
 * - `evictable` is false. Nothing resumes an in-flight prompt after the process dies; the
 *   transcript survives in the file and the next turn opens it again.
 */

/** The Node host options the workerd type does not name: a database path and a config dir. */
type NodeHostOptions = HostOptions & {
  readonly database?: { readonly path?: string }
  readonly config?: {
    readonly directory?: string
    readonly project?: boolean
    readonly file?: string
    readonly content?: string
  }
}

const messageOf = (cause: unknown): string =>
  cause !== null && typeof cause === "object" && "message" in cause
    ? String(cause.message)
    : String(cause)

export const databasePathOf = (input: {
  readonly directory: string
  readonly id: string
}): string => join(input.directory, input.id + ".sqlite")

export interface LocalStorageInput {
  /** The workstream. Session names are only unique within it. */
  readonly id: string
  /** Where the per-workstream SQLite file lives; created when absent. */
  readonly directory: string
  /** The directory OpenCode files sessions and resolves config under. */
  readonly cwd: string
}

/** An `OpenCode.Storage` layer whose host is this Node process. */
export const LocalStorage = (input: LocalStorageInput): Layer.Layer<Storage> =>
  Layer.succeed(Storage, {
    instance: Effect.succeed({
      id: input.id,
      evictable: false,
      open: (options: HostOptions) =>
        Effect.tryPromise({
          try: async () => {
            await mkdir(input.directory, { recursive: true })
            const node = options as NodeHostOptions
            // Imported where it runs: `@opencode/sdk` is ESM-only and opens a
            // ManagedRuntime plus its own SQLite.
            const { OpenCode } = await import("@opencode/sdk")
            const config = node.config ?? {}
            // `@alchemy.run/opencode` hands the host a config *object* (the provider and model
            // catalog it owns). Node's `create` decodes `config` into `{directory, file,
            // content}` and drops every other key, so the object is serialized into
            // `content`; the directory stays a field because the session location needs it.
            const { directory: _directory, content, ...rest } = config
            const host = await OpenCode.create({
              ...(node as unknown as Parameters<typeof OpenCode.create>[0]),
              database: { path: databasePathOf(input) },
              config: {
                directory: input.cwd,
                ...(config.file === undefined ? {} : { file: config.file }),
                content: content ?? JSON.stringify(rest),
              },
            })
            // The Node and workerd interfaces expose the same client surface; the
            // package's `Host` names the workerd one because that is its only caller.
            return host as unknown as Host
          },
          catch: (cause) => new OpenCodeError({ message: messageOf(cause), cause }),
        }),
    } satisfies InstanceStorage),
  })
