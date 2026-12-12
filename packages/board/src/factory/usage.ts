import { execFileSync } from "node:child_process"

/**
 * The live Go usage meters. This is only the reader: scheduling still lives
 * wherever it lived before. The endpoint returns three windows of the same
 * shape, and the key is a secret — it is read, passed to fetch, and never
 * rendered.
 */

export const USAGE_URL = "https://opencode.ai/inference/go/v1/usage"

export type MeterWindow = "rolling" | "weekly" | "monthly"

export interface Meter {
  readonly status: string
  readonly percent: number
  readonly resetsAt: string
}

export interface Usage {
  readonly rolling: Meter | null
  readonly weekly: Meter | null
  readonly monthly: Meter | null
}

export interface UsageResult {
  readonly usage: Usage
  /** Present only when the meters could not be read. */
  readonly error: string | null
}

export const WINDOWS: ReadonlyArray<MeterWindow> = ["rolling", "weekly", "monthly"]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Read defensively: a missing window or an unexpected field degrades to null,
 * never to a fabricated zero. A meter that cannot be decoded is not "0%".
 */
const decodeMeter = (value: unknown): Meter | null => {
  if (!isRecord(value)) return null
  const percent = value.percent
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null
  const status = typeof value.status === "string" ? value.status : "unknown"
  const resetsAt = typeof value.resetsAt === "string" ? value.resetsAt : ""
  return { status, percent, resetsAt }
}

export const decodeUsage = (value: unknown): Usage => {
  const root = isRecord(value) ? value : {}
  // Some responses nest the meters under `usage`; accept either shape.
  const body = isRecord(root.usage) ? root.usage : root
  const decoded = {} as Record<MeterWindow, Meter | null>
  for (const window of WINDOWS) decoded[window] = decodeMeter(body[window])
  return { rolling: decoded.rolling, weekly: decoded.weekly, monthly: decoded.monthly }
}

export interface ReadKeyOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Runs `pi auth print-api-key --provider opencode-go`; injectable for tests. */
  readonly printKey?: () => string
}

const defaultPrintKey = (): string =>
  execFileSync("pi", ["auth", "print-api-key", "--provider", "opencode-go"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })

/** Environment first, then the pi auth store. Never log the result. */
export const readApiKey = (options: ReadKeyOptions = {}): string | null => {
  const fromEnv = (options.env ?? process.env).OPENCODE_API_KEY?.trim()
  if (fromEnv) return fromEnv
  try {
    const printed = (options.printKey ?? defaultPrintKey)().trim()
    return printed.length > 0 ? printed : null
  } catch {
    return null
  }
}

export interface FetchUsageOptions {
  readonly apiKey: string
  readonly fetchImpl?: typeof fetch | undefined
  readonly url?: string | undefined
}

export const fetchUsage = async (options: FetchUsageOptions): Promise<UsageResult> => {
  const doFetch = options.fetchImpl ?? fetch
  try {
    const response = await doFetch(options.url ?? USAGE_URL, {
      method: "GET",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        accept: "application/json",
      },
    })
    if (!response.ok) {
      return {
        usage: { rolling: null, weekly: null, monthly: null },
        error: `usage request failed: ${response.status}`,
      }
    }
    const json: unknown = await response.json()
    return { usage: decodeUsage(json), error: null }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return {
      usage: { rolling: null, weekly: null, monthly: null },
      error: `usage request failed: ${message}`,
    }
  }
}

export interface ReadUsageOptions extends ReadKeyOptions {
  readonly fetchImpl?: typeof fetch | undefined
  readonly url?: string | undefined
}

/** The whole read: resolve the key, call the endpoint, decode the windows. */
export const readUsage = async (options: ReadUsageOptions = {}): Promise<UsageResult> => {
  const apiKey = readApiKey(options)
  if (!apiKey) {
    return {
      usage: { rolling: null, weekly: null, monthly: null },
      error: "no OpenCode Go key (OPENCODE_API_KEY or pi auth)",
    }
  }
  return fetchUsage({
    apiKey,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.url === undefined ? {} : { url: options.url }),
  })
}

const renderPercent = (meter: Meter | null): string =>
  meter === null ? "unavailable" : `${meter.percent}% (${meter.status})`

export const renderUsage = (result: UsageResult): string => {
  const lines = WINDOWS.map(
    (window) => `  ${window.padEnd(8)} ${renderPercent(result.usage[window])}`,
  )
  const footer = WINDOWS.filter((window) => result.usage[window]?.resetsAt).map(
    (window) => `  ${window.padEnd(8)} resets ${result.usage[window]?.resetsAt}`,
  )
  const head = result.error === null ? "OpenCode Go usage" : `OpenCode Go usage (${result.error})`
  return [head, ...lines, ...footer].join("\n")
}

export const usageJson = (result: UsageResult): string => JSON.stringify(result, null, 2)
