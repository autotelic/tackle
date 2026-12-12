import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import * as AI from "@alchemy.run/ai"
import * as OpenCode from "@alchemy.run/opencode"
import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { RuntimeContext, type BaseRuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import type { Reply } from "@alchemy.run/opencode"
import type { RunSessionOptions, SessionOutcome } from "@autotelic/treadle"
import { HarnessUnavailable } from "./harness.ts"
import { readModels } from "./models.ts"
import { msbRunner } from "../provider/msb.ts"
import { MsbSandboxes } from "../provider/msb-sandboxes.ts"
import { databasePathOf, LocalStorage } from "../provider/opencode-storage.ts"

/**
 * The OpenCode harness, behind the same seam as Pi.
 *
 * `@alchemy.run/opencode` owns the session, the transcript and the coding tools; this module
 * only supplies what the package deliberately leaves to its host:
 * - where the sessions live (a SQLite file per workstream),
 * - where a tool's shell runs (the bench, through `msb`),
 * - which LLM answers (an OpenAI-compatible endpoint, keyed from the environment).
 *
 * - which LLM answers (OpenCode Go's model, keyed from the environment).
 */

class FactoryModel extends AI.Model<FactoryModel>()("factory") {}

export interface OpenCodeHarnessInput {
  /** The bench's sandbox name; every tool call runs inside it. */
  readonly bench: string
  /** Where OpenCode keeps this workstream's session database. */
  readonly home?: string | undefined
  /** The model id at the OpenAI-compatible endpoint. */
  readonly model?: string | undefined
  /** The endpoint; defaults to OpenCode Go's Responses-compatible base. */
  readonly apiUrl?: string | undefined
}

/** The model the harness asks for: the call, the environment, then OpenCode Go's DeepSeek. */
export const modelIdOf = (input: OpenCodeHarnessInput, options: RunSessionOptions): string =>
  input.model ?? process.env["FACTORY_OPENCODE_MODEL"] ?? options.model?.id ?? openCodeGoModel

/** The key and endpoint are a pair; taking one from each is how a wrong URL gets a 401. */
export const endpointOf = (
  input: OpenCodeHarnessInput,
  declared?: string | undefined,
): { key: string; apiKeyName: string; apiUrl: string } => {
  const openCodeKey = process.env["OPENCODE_API_KEY"] ?? ""
  if (openCodeKey !== "")
    return {
      key: openCodeKey,
      apiKeyName: "OPENCODE_API_KEY",
      apiUrl: input.apiUrl ?? process.env["FACTORY_OPENCODE_API_URL"] ?? declared ?? openCodeGo,
    }
  const openRouterKey = process.env["OPENROUTER_API_KEY"] ?? ""
  if (openRouterKey !== "")
    return {
      key: openRouterKey,
      apiKeyName: "OPENROUTER_API_KEY",
      apiUrl:
        input.apiUrl ??
        process.env["FACTORY_OPENCODE_API_URL"] ??
        declared ??
        "https://openrouter.ai/api/v1",
    }
  const openAiKey = process.env["OPENAI_API_KEY"] ?? ""
  return {
    key: openAiKey,
    apiKeyName: "OPENAI_API_KEY",
    apiUrl:
      input.apiUrl ??
      process.env["FACTORY_OPENCODE_API_URL"] ??
      declared ??
      "https://api.openai.com/v1",
  }
}

/**
 * OpenCode Go's DeepSeek endpoint. The catalog gives it both a chat-completions and a
 * Responses base; `@effect/ai-openai` speaks the latter, so that is the one used here.
 */
const openCodeGo = "https://opencode.ai/inference/go/openai/v1"
const openCodeGoModel = "deepseek-v4.1-flash"

const factoryHome = (home: string | undefined): string =>
  home ?? process.env["FACTORY_HOME"] ?? join(homedir(), ".factory")

/**
 * A `RuntimeContext` for a process that is not an Alchemy deployment.
 *
 * The OpenCode harness only needs the service to exist: it captures the context to run tool
 * and model handlers inside it. Nothing here plans, deploys or serves.
 */
const localRuntimeContext = (bench: string): BaseRuntimeContext => ({
  Type: "local",
  id: bench,
  env: process.env,
  get: () => Effect.succeed(undefined),
  set: (id: string) => Effect.succeed(id),
})

const jsonl = (messages: ReadonlyArray<unknown>): string =>
  messages.map((message) => JSON.stringify(message)).join("\n") + "\n"

/**
 * The tools a factory session may call.
 *
 * `AI.CodingTools` is only the six sandbox-backed tags (`@alchemy.run/opencode/src/
 * CodingTools.ts`: Bash, Read, Edit, Write, Grep, Glob); OpenCode's own tools are separate
 * builtins, and a harness is given exactly the `tools` it lists (`src/Harness.ts`, where
 * `options.tools ?? []` becomes the allow-list). So `subagent` has to be named here, or the
 * agent cannot hand work off. OpenCode 2.3.2 calls it `subagent` (it renamed the old `task`
 * tool; see `@opencode/core`'s `RENAMED_TOOLS`).
 */
export const factoryTools = [AI.CodingTools, OpenCode.Subagent] as const

/** The assistant text of a transcript slice: what the pass said, for the receipt. */
const assistantTextOf = (messages: Reply["messages"]): string =>
  messages
    .flatMap((message) =>
      message.type !== "assistant" || !Array.isArray(message["content"])
        ? []
        : (message["content"] as ReadonlyArray<{ type: string; text?: string }>)
            .filter((content) => content.type === "text")
            .map((content) => content.text ?? ""),
    )
    .join("\n")

/**
 * The accounting one pass's assistant steps report.
 *
 * OpenCode stores it on each `assistant` row of the transcript
 * (`~/.factory/opencode/<home>.sqlite`, table `session_message`) as
 * `tokens: { input, output, reasoning, cache: { read, write } }` plus a top-level
 * `cost`. `tokens` here is the single count `SessionOutcome` wants: treadle takes pi's
 * `stats.tokens.total`, which is input plus output. Reasoning and cache reads/writes stay
 * separate because providers disagree on whether they are already inside input/output, so
 * adding them could count the same tokens twice.
 */
export interface PassUsage {
  readonly tokens: number
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly costUsd: number
}

const countOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined

/**
 * Sum usage over a pass's assistant messages. A missing or unusable field contributes 0 for
 * that field alone; nothing is inferred from another field or from a price table.
 */
export const usageOf = (messages: Reply["messages"]): PassUsage => {
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  let costUsd = 0
  let assistants = 0
  let everyStepPriced = true
  for (const message of messages) {
    if (message.type !== "assistant") continue
    assistants += 1
    const tokens = objectOf(message["tokens"])
    const cache = objectOf(tokens?.["cache"])
    input += countOf(tokens?.["input"])
    output += countOf(tokens?.["output"])
    reasoning += countOf(tokens?.["reasoning"])
    cacheRead += countOf(cache?.["read"])
    cacheWrite += countOf(cache?.["write"])
    // A step without a finite `cost` is unpriced, not free: a partial sum would make a
    // session look cheaper than it was, and inventing a price from tokens is worse. Report
    // 0 and let the reader know the accounting is absent. OpenCode Go bills its usage into
    // the subscription, so an all-zero cost reported by every step is a genuine $0.
    const cost = message["cost"]
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) costUsd += cost
    else everyStepPriced = false
  }
  return {
    tokens: input + output,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    costUsd: assistants === 0 || !everyStepPriced ? 0 : costUsd,
  }
}

/** What a later prompt added, found by the first message of the first answer. */
const sliceFrom = (messages: Reply["messages"], firstId: string | undefined): Reply["messages"] => {
  if (firstId === undefined) return messages
  const index = messages.findIndex((message) => message.id === firstId)
  return index < 0 ? messages : messages.slice(index)
}

export const openCodeHarness = async (
  input: OpenCodeHarnessInput,
  options: RunSessionOptions,
): Promise<SessionOutcome> => {
  // The control repo's `Models` resource names the endpoint; the kernel has already resolved
  // the account it chose into OPENCODE_API_KEY. Absent a declaration, the built-in endpoint
  // and the environment's keys are the fallback.
  const models = await readModels({ env: process.env })
  const endpoint = endpointOf(input, models?.inference.apiUrl)
  if (endpoint.key === "")
    throw new HarnessUnavailable({
      kind: "opencode",
      message:
        "no model key: declare a Models account whose keyEnv is set, or set OPENCODE_API_KEY, OPENROUTER_API_KEY or OPENAI_API_KEY",
    })

  const started = Date.now()
  const root = join(factoryHome(input.home), "opencode")
  const dbPath = databasePathOf({ directory: root, id: input.bench })

  // The bench is the unit of execution. An absent one is a refusal, not a run on the host.
  const bench = await msbRunner()(["inspect", input.bench, "--format", "json"])
  if (bench.code !== 0)
    throw new HarnessUnavailable({
      kind: "opencode",
      message:
        "bench " +
        input.bench +
        " is not available (" +
        (bench.stderr.trim() || "msb inspect failed") +
        "); create the bench before running OpenCode",
    })
  // `config.directory` is where OpenCode files sessions and reads config; it is not the
  // repository. `/repo` is the bench path every tool resolves against.
  const configDir = join(root, input.bench)
  await mkdir(configDir, { recursive: true })

  // The OpenCode Go endpoint routes by a per-session header; without it every request is a
  // 400 MissingSessionID, and with the old Aliyun host the key is a 401. The client transform
  // is where that header belongs: it is a property of the endpoint, not of the agent.
  const session = "factory-" + input.bench + "-" + Date.now()
  const withSession = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    HttpClient.mapRequest(client, (request) =>
      HttpClientRequest.setHeader(request, "x-opencode-session", session),
    )
  const ModelLive = FactoryModel.layer(
    OpenAiLanguageModel.layer({ model: modelIdOf(input, options) }).pipe(
      Layer.provide(
        OpenAiClient.layer({
          apiKey: Redacted.make(endpoint.key),
          apiUrl: endpoint.apiUrl,
          transformClient: withSession,
        }),
      ),
      Layer.provide(FetchHttpClient.layer),
    ),
    {},
  )

  const layer = Layer.mergeAll(
    LocalStorage({ id: input.bench, directory: root, cwd: configDir }),
    ModelLive,
    OpenCode.CodingTools,
    MsbSandboxes({ name: input.bench }),
    Layer.succeed(RuntimeContext, localRuntimeContext(input.bench)),
  ).pipe(Layer.orDie)

  const program: Effect.Effect<Reply, unknown, unknown> = Effect.gen(function* () {
    const harness = yield* OpenCode.Harness({
      name: "factory",
      models: [FactoryModel],
      tools: factoryTools,
      // OpenCode files its session under this host directory; it must exist. Tools do not
      // work here: every coding tool resolves against the bench through `AI.Sandbox`.
      cwd: configDir,
    })
    const session = harness.session("conversation")
    let reply = yield* session.prompt(options.prompt)
    // OpenCode's `subagent` always runs in the background: `prompt` returns at the parent's
    // idle while the child is still working, and the child's result arrives later as a
    // message. Without this wait a pass that delegated ends with no answer and reads as
    // no-work. `wait` returns when the session has nothing left to run.
    yield* session.wait
    let all = yield* session.messages
    const firstId = reply.messages[0]?.id
    let tail = sliceFrom(all, firstId)
    // A finished child posts an unanswered user message. If the session went idle with that
    // message still unanswered, run one continuation so the result is actually used.
    if (tail[tail.length - 1]?.type === "user") {
      reply = yield* session.prompt("Continue: use the result you just received.")
      yield* session.wait
      all = yield* session.messages
      tail = sliceFrom(all, firstId)
    }
    return { messages: tail, text: assistantTextOf(tail) }
  })

  try {
    // The layer is built for this run, so its requirements are discharged here; the cast is
    // only the package's deliberate `unknown` requirement on `Harness`.
    const runnable = Effect.provide(program, layer) as Effect.Effect<Reply, unknown, never>
    const reply = await Effect.runPromise(
      runnable.pipe(Effect.timeout(options.timeoutMs)) as Effect.Effect<Reply, unknown, never>,
    )

    const assistant = reply.messages.filter((message) => message.type === "assistant").length
    const usage = usageOf(reply.messages)
    // The kernel asks for one log per pass. Honouring it keeps a pass's transcript
    // addressable; the bench-wide file kept only the last pass's.
    const logPath = options.logPath
    await mkdir(dirname(logPath), { recursive: true })
    await writeFile(logPath, jsonl(reply.messages), "utf8")

    return {
      terminal: "completed",
      turns: assistant,
      durationMs: Date.now() - started,
      logPath,
      lastAssistantText: reply.text,
      // Summed from the transcript's assistant steps, which is the only accounting the
      // harness has. The kernel's wall-clock cap still applies; a missing field stays 0.
      costUsd: usage.costUsd,
      tokens: usage.tokens,
    }
  } catch (cause) {
    if (cause instanceof HarnessUnavailable) throw cause
    return {
      terminal: "failed",
      reason: cause instanceof Error ? cause.message : String(cause),
      turns: 0,
      durationMs: Date.now() - started,
      logPath: dbPath,
      lastAssistantText: null,
      costUsd: 0,
      tokens: 0,
    }
  }
}
