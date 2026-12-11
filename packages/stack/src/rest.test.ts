import { Effect } from "effect"
import { expect, test } from "vitest"
import { restHostedClient, type RestHostedConfig } from "./rest.ts"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

interface Call {
  readonly method: string
  readonly url: string
  readonly body: string | undefined
  readonly auth: string | undefined
}

const fakeFetch = (
  calls: Call[],
  responses: ReadonlyArray<{ status: number; body: unknown }>,
): typeof fetch => {
  let index = 0
  return (async (input: string | URL, init?: RequestInit) => {
    const response = responses[index++] ?? { status: 500, body: { error: "unexpected" } }
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? init.body : undefined,
      auth: (init?.headers as Record<string, string> | undefined)?.["authorization"],
    })
    return new Response(response.status === 204 ? null : JSON.stringify(response.body), {
      status: response.status,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
}

const config = (fetchImpl: typeof fetch): RestHostedConfig => ({
  baseUrl: "https://provider.test/",
  fetch: fetchImpl,
  auth: { header: "authorization", value: "Bearer token" },
  create: {
    path: "/sandboxes",
    body: (input) => ({ template: input.template, arch: input.arch, key: input.key }),
    parse: (value) => {
      const row = value as { id: string; url: string }
      return { id: row.id, url: row.url }
    },
  },
  find: {
    path: (key) => "/sandboxes/" + key,
    parse: (value, key) => {
      if (value === undefined) return undefined
      const row = value as { id: string; url: string }
      return { id: row.id, url: row.url }
    },
  },
  exec: {
    path: (id) => "/sandboxes/" + id + "/exec",
    body: (argv) => ({ argv }),
    parse: (value) => value as { code: number; stdout: string; stderr: string },
  },
  stop: { path: (id) => "/sandboxes/" + id },
})

test("create posts the template and arch with the auth header", async () => {
  const calls: Call[] = []
  const client = restHostedClient(
    config(fakeFetch(calls, [{ status: 200, body: { id: "sbx-1", url: "https://sbx-1.test" } }])),
  )
  const sandbox = await run(
    client.create({ key: "perms-1862", template: "bench:shakti", arch: "amd64" }),
  )
  expect(sandbox.url).toBe("https://sbx-1.test")
  expect(calls[0]?.url).toBe("https://provider.test/sandboxes")
  expect(calls[0]?.body).toBe(
    JSON.stringify({ template: "bench:shakti", arch: "amd64", key: "perms-1862" }),
  )
  expect(calls[0]?.auth).toBe("Bearer token")
})

test("find maps a 404 to absence, not a failure", async () => {
  const calls: Call[] = []
  const client = restHostedClient(
    config(fakeFetch(calls, [{ status: 404, body: { error: "none" } }])),
  )
  expect(await run(client.find("nope"))).toBeUndefined()
})

test("exec and stop travel to the sandbox's own paths", async () => {
  const calls: Call[] = []
  const client = restHostedClient(
    config(
      fakeFetch(calls, [
        { status: 200, body: { id: "sbx-1", url: "https://sbx-1.test" } },
        { status: 200, body: { code: 0, stdout: "ok", stderr: "" } },
        { status: 204, body: {} },
      ]),
    ),
  )
  const sandbox = await run(client.find("perms-1862"))
  if (sandbox === undefined) return
  expect(await run(sandbox.exec(["sh", "-lc", "true"]))).toEqual({
    code: 0,
    stdout: "ok",
    stderr: "",
  })
  await run(sandbox.stop)
  expect(calls.map((call) => call.method + " " + call.url)).toEqual([
    "GET https://provider.test/sandboxes/perms-1862",
    "POST https://provider.test/sandboxes/sbx-1/exec",
    "DELETE https://provider.test/sandboxes/sbx-1",
  ])
})
