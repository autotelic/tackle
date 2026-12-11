import { Effect } from "effect"
import { HostedError } from "./errors.ts"
import type { HostedClient, HostedSandbox } from "./hosted.ts"

/**
 * A hosted provider as data.
 *
 * E2B, Archil and anything else that speaks HTTP differ in paths and JSON, not in the verbs the
 * engine needs. A config names the paths and the decoders; this client does the rest. That keeps a
 * provider adapter a table rather than a new module per vendor.
 */

export interface RestHostedConfig {
  readonly baseUrl: string
  /** The header the token travels in; `authorization` with a Bearer prefix is the common case. */
  readonly auth?: { readonly header: string; readonly value: string } | undefined
  readonly create: {
    readonly path: string
    readonly body: (input: {
      readonly key: string
      readonly template: string
      readonly arch: "arm64" | "amd64"
    }) => unknown
    readonly parse: (json: unknown) => { readonly id: string; readonly url: string }
  }
  readonly find: {
    readonly path: (key: string) => string
    readonly parse: (
      json: unknown,
      key: string,
    ) => { readonly id: string; readonly url: string } | undefined
  }
  readonly exec: {
    readonly path: (id: string) => string
    readonly body: (argv: ReadonlyArray<string>) => unknown
    readonly parse: (json: unknown) => {
      readonly code: number
      readonly stdout: string
      readonly stderr: string
    }
  }
  readonly stop: { readonly path: (id: string) => string }
  readonly fetch?: typeof fetch | undefined
}

const json = async (response: Response): Promise<unknown> => {
  const text = await response.text()
  if (text === "") return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export const restHostedClient = (config: RestHostedConfig): HostedClient => {
  const fetchImpl = config.fetch ?? fetch
  const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
    fetchImpl(config.baseUrl.replace(/\/$/u, "") + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(config.auth === undefined ? {} : { [config.auth.header]: config.auth.value }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  const sandbox = (found: { readonly id: string; readonly url: string }): HostedSandbox => ({
    id: found.id,
    url: found.url,
    exec: (argv) =>
      Effect.tryPromise({
        try: async () => {
          const response = await call("POST", config.exec.path(found.id), config.exec.body(argv))
          if (!response.ok)
            throw new HostedError({
              message: "exec " + response.status + ": " + (await response.text()),
            })
          return config.exec.parse(await json(response))
        },
        catch: (cause) =>
          cause instanceof HostedError ? cause : new HostedError({ message: String(cause) }),
      }),
    stop: Effect.tryPromise({
      try: async () => {
        const response = await call("DELETE", config.stop.path(found.id))
        if (!response.ok && response.status !== 404)
          throw new HostedError({ message: "stop " + response.status })
      },
      catch: (cause) =>
        cause instanceof HostedError ? cause : new HostedError({ message: String(cause) }),
    }),
  })

  return {
    create: (input) =>
      Effect.tryPromise({
        try: async () => {
          const response = await call("POST", config.create.path, config.create.body(input))
          if (!response.ok)
            throw new HostedError({
              message: "create " + response.status + ": " + (await response.text()),
            })
          return sandbox(config.create.parse(await json(response)))
        },
        catch: (cause) =>
          cause instanceof HostedError ? cause : new HostedError({ message: String(cause) }),
      }),

    find: (key) =>
      Effect.tryPromise({
        try: async () => {
          const response = await call("GET", config.find.path(key))
          if (response.status === 404) return undefined
          if (!response.ok)
            throw new HostedError({
              message: "find " + response.status + ": " + (await response.text()),
            })
          const found = config.find.parse(await json(response), key)
          return found === undefined ? undefined : sandbox(found)
        },
        catch: (cause) =>
          cause instanceof HostedError ? cause : new HostedError({ message: String(cause) }),
      }),
  }
}
