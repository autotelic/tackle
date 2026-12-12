import { readFile } from "node:fs/promises"
import { join } from "node:path"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { fetchUsage } from "./usage.ts"
import { factoryHome } from "./store.ts"

/**
 * The model endpoint the control repo declared.
 *
 * `Models` in `provider/models.ts` reconciles this artifact; the kernel is not the stack, so it
 * reads the declaration instead of sharing a runtime object. It holds no secret: accounts name
 * the environment variable that carries the key, and the kernel resolves that name in its own
 * environment.
 */
const ModelAccount = Schema.Struct({
  id: Schema.String,
  keyEnv: Schema.String,
})

export const ModelsArtifact = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  inference: Schema.Struct({ apiUrl: Schema.String }),
  accounts: Schema.Array(ModelAccount),
  limits: Schema.Struct({ usageUrl: Schema.NullOr(Schema.String) }),
  routing: Schema.Literals(["first", "least-used"]),
  present: Schema.Array(Schema.String),
  ready: Schema.Boolean,
  /** The endpoint's default model, when the declaration names one. */
  model: Schema.optional(Schema.String),
})
export type ModelsArtifact = typeof ModelsArtifact.Type
export type ModelAccount = typeof ModelAccount.Type

/** Where the stack writes a model declaration. Read defensively: absent is not an error. */
export const modelsFile = (id: string, home = factoryHome()): string =>
  join(home, "models", id + ".json")

export const modelsId = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env["FACTORY_MODELS_ID"] ?? "opencode-go"

export const readModels = async (
  input: {
    readonly id?: string | undefined
    readonly home?: string | undefined
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
): Promise<ModelsArtifact | undefined> => {
  const id = input.id ?? modelsId(input.env)
  const text = await readFile(modelsFile(id, input.home ?? factoryHome()), "utf8").catch(
    () => undefined,
  )
  if (text === undefined) return undefined
  const decoded = Schema.decodeResult(Schema.fromJsonString(ModelsArtifact))(text)
  return Result.isSuccess(decoded) ? decoded.success : undefined
}

const keyOf = (account: ModelAccount, env: Readonly<Record<string, string | undefined>>): string =>
  (env[account.keyEnv] ?? "").trim()

/** Accounts whose key this process actually has, in declaration order. */
export const availableAccounts = (
  models: ModelsArtifact,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<ModelAccount> => models.accounts.filter((account) => keyOf(account, env) !== "")

export interface ChosenAccount {
  readonly account: ModelAccount
  readonly key: string
  /** The rolling meter that chose it, when least-used routing read one. */
  readonly percent?: number | undefined
}

/**
 * Choose the account a pass runs on.
 *
 * `least-used` reads each present account's rolling meter and takes the lowest; a meter that
 * cannot be read is not a vote (a 401 is not "0%"). With no usable meter, the first present
 * account wins, which is also what `first` means. The caller injects `usage` so the choice is
 * testable without a network.
 */
export const chooseAccount = async (input: {
  readonly models: ModelsArtifact
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly usage?: (apiKey: string) => Promise<number | undefined>
}): Promise<ChosenAccount | undefined> => {
  const env = input.env ?? process.env
  const present = availableAccounts(input.models, env)
  if (present.length === 0) return undefined
  const first: ChosenAccount = {
    account: present[0]!,
    key: keyOf(present[0]!, env),
  }
  if (input.models.routing !== "least-used" || present.length === 1) return first

  const read =
    input.usage ??
    (async (apiKey: string) => {
      const result = await fetchUsage({ apiKey }).catch(() => undefined)
      if (result === undefined || result.error !== null) return undefined
      return (
        result.usage.rolling?.percent ??
        result.usage.weekly?.percent ??
        result.usage.monthly?.percent
      )
    })
  const measured = await Promise.all(
    present.map(async (account) => {
      const percent = await read(keyOf(account, env)).catch(() => undefined)
      return { account, key: keyOf(account, env), percent }
    }),
  )
  const usable = measured.filter(
    (entry): entry is ChosenAccount & { percent: number } =>
      entry.percent !== undefined && Number.isFinite(entry.percent),
  )
  if (usable.length === 0) return first
  return usable.reduce((least, entry) => (entry.percent < least.percent ? entry : least))
}
