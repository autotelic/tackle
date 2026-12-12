import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Data, Effect } from "effect"
import { factoryHome } from "./config.ts"

/**
 * The model endpoint as a resource.
 *
 * A model provider is a fact the factory declares once: where inference lives, where usage is
 * reported, and which accounts may reach it. The account is a NAME — `keyEnv` — because the
 * factory's secrets contract is that the environment is the interface and the host owns the
 * values. Reconcile checks only whether each named variable is set, then writes the runtime
 * contract (`~/.factory/models/<id>.json`) that the harness reads.
 *
 * Absent keys are not a reconcile failure: `ready` is false, and the pass that needs a model
 * refuses later with the same names-only answer. Storing a value here would be the second
 * secret, and the one that leaks into a state file.
 */

export interface ModelAccount {
  readonly id: string
  readonly keyEnv: string
}

export interface ModelsProps {
  readonly id: string
  readonly provider: string
  readonly apiUrl: string
  readonly usageUrl?: string | undefined
  readonly accounts: ReadonlyArray<ModelAccount>
  readonly routing?: "first" | "least-used" | undefined
  readonly home?: string | undefined
}

export interface ModelsAttributes {
  readonly id: string
  readonly provider: string
  readonly inference: { readonly apiUrl: string }
  readonly accounts: ReadonlyArray<ModelAccount>
  readonly limits: { readonly usageUrl: string | null }
  readonly routing: "first" | "least-used"
  readonly present: ReadonlyArray<string>
  readonly ready: boolean
  readonly file: string
}

export type ModelsResource = Alchemy.Resource<"Tackle.Models", ModelsProps, ModelsAttributes>

export const Models = Alchemy.Resource<ModelsResource>("Tackle.Models", {
  defaultRemovalPolicy: "retain",
})

export class ModelsError extends Data.TaggedError("ModelsError")<{
  readonly message: string
}> {}

/** The attribute file the harness reads; one file per endpoint, outside any governed tree. */
export const modelsFile = (props: ModelsProps): string =>
  join(props.home ?? factoryHome(), "models", props.id + ".json")

const absolute = (value: string): boolean => {
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && url.host !== ""
  } catch {
    return false
  }
}

const validated = (
  props: ModelsProps,
): Effect.Effect<
  {
    readonly routing: "first" | "least-used"
    readonly usageUrl: string | null
  },
  ModelsError
> =>
  Effect.gen(function* () {
    if (props.apiUrl.trim() === "")
      return yield* Effect.fail(
        new ModelsError({ message: "ModelsInvalid: " + props.id + " declares an empty apiUrl" }),
      )
    if (!absolute(props.apiUrl))
      return yield* Effect.fail(
        new ModelsError({
          message: "ModelsInvalid: " + props.id + " apiUrl is not an absolute URL: " + props.apiUrl,
        }),
      )
    if (props.usageUrl !== undefined && !absolute(props.usageUrl))
      return yield* Effect.fail(
        new ModelsError({
          message:
            "ModelsInvalid: " + props.id + " usageUrl is not an absolute URL: " + props.usageUrl,
        }),
      )
    if (props.accounts.length === 0)
      return yield* Effect.fail(
        new ModelsError({ message: "ModelsInvalid: " + props.id + " declares no accounts" }),
      )
    const seen = new Set<string>()
    for (const account of props.accounts) {
      if (account.id.trim() === "")
        return yield* Effect.fail(
          new ModelsError({ message: "ModelsInvalid: " + props.id + " has an account with no id" }),
        )
      if (account.keyEnv.trim() === "")
        return yield* Effect.fail(
          new ModelsError({
            message: "ModelsInvalid: " + props.id + " account " + account.id + " names no keyEnv",
          }),
        )
      if (seen.has(account.id))
        return yield* Effect.fail(
          new ModelsError({
            message: "ModelsInvalid: " + props.id + " repeats account id " + account.id,
          }),
        )
      seen.add(account.id)
    }
    return {
      routing: props.routing ?? "first",
      usageUrl: props.usageUrl ?? null,
    }
  })

export interface ModelsEnv {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

const keyPresent = (env: Readonly<Record<string, string | undefined>>, name: string): boolean => {
  const value = env[name]
  return value !== undefined && value !== ""
}

export const modelsAttributes = (
  props: ModelsProps,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<ModelsAttributes, ModelsError> =>
  Effect.gen(function* () {
    const { routing, usageUrl } = yield* validated(props)
    // Presence, never the value: the name is the whole record.
    const present = props.accounts
      .filter((account) => keyPresent(env, account.keyEnv))
      .map((account) => account.id)
    return {
      id: props.id,
      provider: props.provider,
      inference: { apiUrl: props.apiUrl },
      accounts: props.accounts,
      limits: { usageUrl },
      routing,
      present,
      ready: present.length > 0,
      file: modelsFile(props),
    }
  })

const writeArtifact = async (attributes: ModelsAttributes): Promise<void> => {
  await mkdir(dirname(attributes.file), { recursive: true })
  // `mode` only affects a new file; a rewrite keeps the creation mode anyway, but be explicit.
  await writeFile(attributes.file, JSON.stringify(attributes, null, 2) + "\n", { mode: 0o600 })
  await chmod(attributes.file, 0o600)
}

export const ensureModels = (
  props: ModelsProps,
  env: ModelsEnv = {},
): Effect.Effect<ModelsAttributes, ModelsError> =>
  Effect.gen(function* () {
    const attributes = yield* modelsAttributes(props, env.env ?? process.env)
    yield* Effect.tryPromise({
      try: () => writeArtifact(attributes),
      catch: (cause) => new ModelsError({ message: "ModelsWrite: " + String(cause) }),
    })
    return attributes
  })

/** Read the runtime contract; a malformed or foreign file reads as absence, never a crash. */
export const readModels = async (props: ModelsProps): Promise<ModelsAttributes | undefined> => {
  const text = await readFile(modelsFile(props), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text) as unknown
    if (value === null || typeof value !== "object") return undefined
    const row = value as Record<string, unknown>
    if (row["id"] !== props.id) return undefined
    if (typeof row["provider"] !== "string") return undefined
    if (typeof row["ready"] !== "boolean") return undefined
    if (!Array.isArray(row["present"])) return undefined
    return value as ModelsAttributes
  } catch {
    return undefined
  }
}

export const ModelsProvider = (env: ModelsEnv = {}) =>
  Provider.effect(
    Models,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: ModelsProps }) {
          const stored = yield* Effect.promise(() => readModels(olds))
          return stored
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: ModelsProps }) {
          return yield* ensureModels(news, env)
        }),
        delete: Effect.fn(function* ({
          id,
          output,
        }: {
          readonly id: string
          readonly output: ModelsAttributes
        }) {
          yield* Effect.logInfo(
            "Tackle.Models " + id + ": retained at " + output.file + "; delete is a no-op",
          )
        }),
      }
    }),
  )
