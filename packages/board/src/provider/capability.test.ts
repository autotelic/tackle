import { Effect } from "effect"
import { expect, test } from "vitest"
import { leaseOf, resolveCapability, sinkFor } from "./capability.ts"
import type { CapabilityExec } from "./capability.ts"
import type { ExecResult } from "./msb.ts"

const execWith =
  (responses: Readonly<Record<string, ExecResult>>): CapabilityExec =>
  async (argv) =>
    responses[argv[0] ?? ""] ?? { code: 1, stdout: "", stderr: "not stubbed" }

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

test("deadbolt resolves a reference to the value, trimmed", async () => {
  const value = await run(
    resolveCapability(
      { account: "github", tier: "use", via: "deadbolt", ref: "deadbolt://work/GitHub/token" },
      execWith({ deadbolt: { code: 0, stdout: "secret\n", stderr: "" } }),
    ),
  )
  expect(value).toBe("secret")
})

test("doppler resolves one key, never a whole config", async () => {
  const calls: Array<ReadonlyArray<string>> = []
  const exec: CapabilityExec = async (argv) => {
    calls.push([...argv])
    return { code: 0, stdout: "dsec\n", stderr: "" }
  }
  const value = await run(
    resolveCapability(
      { account: "model", tier: "use", via: "doppler", ref: "ANTHROPIC_API_KEY" },
      exec,
    ),
  )
  expect(value).toBe("dsec")
  expect(calls[0]).toEqual(["doppler", "secrets", "get", "ANTHROPIC_API_KEY", "--plain"])
})

test("env is the CI replay lane, and a missing variable is a refusal", async () => {
  process.env["STACK_TEST_TOKEN"] = "from-env"
  try {
    expect(
      await run(
        resolveCapability(
          { account: "x", tier: "use", via: "env", ref: "STACK_TEST_TOKEN" },
          async () => {
            throw new Error("must not shell out")
          },
        ),
      ),
    ).toBe("from-env")
    const error = await run(
      Effect.flip(
        resolveCapability(
          { account: "x", tier: "use", via: "env", ref: "STACK_TEST_MISSING" },
          async () => {
            throw new Error("must not shell out")
          },
        ),
      ),
    )
    expect(error.message).toContain("STACK_TEST_MISSING is not set")
  } finally {
    delete process.env["STACK_TEST_TOKEN"]
  }
})

test("a lease proves a deadbolt ref through the broker path and never carries the value", async () => {
  const calls: Array<ReadonlyArray<string>> = []
  const exec: CapabilityExec = async (argv) => {
    calls.push([...argv])
    // A child that echoes its environment must not be able to inject the value into the
    // lease: the probe reads the code, never stdout.
    return { code: 0, stdout: "secret-from-the-broker\n", stderr: "" }
  }
  const lease = await run(
    leaseOf({
      entry: {
        account: "github",
        tier: "use",
        via: "deadbolt",
        ref: "deadbolt://work/GitHub/token",
      },
      exec,
      ttlSeconds: 900,
      now: Date.parse("2026-12-10T00:00:00.000Z"),
    }),
  )
  expect(calls).toEqual([
    ["deadbolt", "run", "--env", "DEADBOLT_PROBE=deadbolt://work/GitHub/token", "--", "true"],
  ])
  expect(JSON.stringify(lease)).not.toContain("secret")
  expect("value" in lease).toBe(false)
  expect(lease.tier).toBe("use")
  expect(lease.expiresAt).toBe("2026-12-10T00:15:00.000Z")
})

test("a broker failure is a typed CapabilityError, not an env fallback", async () => {
  process.env["GH_TOKEN"] = "from-env"
  try {
    const error = await run(
      Effect.flip(
        leaseOf({
          entry: {
            account: "github",
            tier: "use",
            via: "deadbolt",
            ref: "deadbolt://work/GitHub/token",
          },
          exec: async () => ({ code: 4, stdout: "", stderr: "daemon refused" }),
          ttlSeconds: 900,
        }),
      ),
    )
    expect(error._tag).toBe("CapabilityError")
    expect(error.message).toContain("daemon refused")
  } finally {
    delete process.env["GH_TOKEN"]
  }
})

test("HTTP-backed providers broker at egress; E2B gets the env", () => {
  expect(sinkFor("local")).toBe("egress")
  expect(sinkFor("archil")).toBe("egress")
  expect(sinkFor("e2b")).toBe("env")
})
