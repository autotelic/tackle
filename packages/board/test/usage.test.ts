/* oxlint-disable plumb/prefer-property-tests -- one meter decode plus one command-boundary fixture. */
import { expect, test } from "vitest"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { promisify } from "node:util"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import {
  decodeUsage,
  fetchUsage,
  readUsage,
  renderUsage,
  USAGE_URL,
  type Usage,
} from "../src/factory/usage.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

const cli = fileURLToPath(new URL("../src/factory/cli.ts", import.meta.url))

const fixture = {
  rolling: { status: "ok", percent: 12.5, resetsAt: clock.iso() },
  weekly: { status: "warning", percent: 68, resetsAt: clock.iso(169200000) },
  monthly: { status: "ok", percent: 41, resetsAt: clock.iso(687600000) },
}

const empty: Usage = { rolling: null, weekly: null, monthly: null }

test("decodes the three windows and degrades a malformed meter to null", () => {
  expect(decodeUsage(fixture)).toEqual({
    rolling: fixture.rolling,
    weekly: fixture.weekly,
    monthly: fixture.monthly,
  })
  expect(decodeUsage({ rolling: { status: "ok" }, weekly: fixture.weekly })).toEqual({
    rolling: null,
    weekly: fixture.weekly,
    monthly: null,
  })
  expect(decodeUsage(undefined)).toEqual(empty)
  // The endpoint may wrap the meters; accept either shape.
  expect(decodeUsage({ usage: fixture }).monthly).toEqual(fixture.monthly)
})

test("fetchUsage sends the key as a bearer header and never echoes it", async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = []
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
    })
    return new Response(JSON.stringify(fixture), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch

  const result = await fetchUsage({ apiKey: "sk-secret-go-key", fetchImpl: fakeFetch })
  expect(result.error).toBeNull()
  expect(result.usage.weekly?.percent).toBe(68)
  expect(seen[0]?.url).toBe(USAGE_URL)
  expect(seen[0]?.headers.authorization).toBe("Bearer sk-secret-go-key")
  expect(renderUsage(result)).not.toContain("sk-secret-go-key")
})

test("a failed request reports an error rather than a zero meter", async () => {
  const fakeFetch = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch
  const result = await fetchUsage({ apiKey: "k", fetchImpl: fakeFetch, url: "https://x.test/u" })
  expect(result.error).toContain("401")
  expect(result.usage.rolling).toBeNull()
  expect(renderUsage(result)).toContain("unavailable")
})

test("factory usage --json reads a served fixture", async () => {
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer fixture-key") {
      response.statusCode = 401
      response.end("unauthorized")
      return
    }
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify(fixture))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("no server address")
    const run = await promisify(execFile)(
      process.execPath,
      ["--conditions=development", cli, "usage", "--json"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCODE_API_KEY: "fixture-key",
          FACTORY_USAGE_URL: `http://127.0.0.1:${address.port}/usage`,
        },
      },
    )
    expect(run.stderr).toBe("")
    const printed = JSON.parse(run.stdout) as { error: string | null; usage: Usage }
    expect(printed.error).toBeNull()
    expect(printed.usage.rolling?.percent).toBe(12.5)
    expect(printed.usage.weekly?.status).toBe("warning")
    expect(run.stdout).not.toContain("fixture-key")
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
