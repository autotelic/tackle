import { exec, spawnSync } from "node:child_process"
import { promisify } from "node:util"
import { readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { raiseDesk } from "./desk.ts"
import { appendEvent } from "./events.ts"
import { activityOf } from "./activity.ts"
import { receiptsDir } from "./kernel.ts"
import { landingLock, readWorkstream, writeWorkstream, type Workstream } from "./store.ts"
import { alive } from "@autotelic/room/run"

/** One declared gate's exact outcome, kept with the workstream that earned it. */
export type GateFailureKind = "ok" | "load-error" | "timeout" | "test-timeout" | "failed"

export interface GateResult {
  readonly name: string
  readonly command: string
  readonly exit: number
  readonly durationMs: number
  readonly output: string
  readonly failure: string
  readonly failureKind: GateFailureKind
  readonly failures: ReadonlyArray<string>
  readonly timeoutMs: number
  /** The worktree head the gate ran at: the instant this verdict describes. */
  readonly head: string
  /** Where the verdict came from: this host's run, or a CI check the watcher read. */
  readonly source?: "local" | "ci" | undefined
}

export interface ReadyResult {
  readonly ok: boolean
  readonly checks: ReadonlyArray<GateResult>
  readonly reason?: string | undefined
}

const CompressionProof = Schema.Struct({
  findingsBefore: Schema.Finite,
  findingsAfter: Schema.Finite,
  consolidated: Schema.Finite,
  deleted: Schema.Finite,
  locNet: Schema.Finite,
  effectBefore: Schema.Struct({
    bespokeErrorUnion: Schema.Finite,
    throwCount: Schema.Finite,
    dateNow: Schema.Finite,
    consoleLog: Schema.Finite,
  }),
  effectAfter: Schema.Struct({
    bespokeErrorUnion: Schema.Finite,
    throwCount: Schema.Finite,
    dateNow: Schema.Finite,
    consoleLog: Schema.Finite,
  }),
  ruleGaps: Schema.Array(Schema.String),
  /**
   * Why a consolidation that removed nothing was still worth making.
   *
   * A cut that reports consolidations with `locNet >= 0` moved code rather than
   * compressing it. That is sometimes right (one shape replacing two, at equal
   * length) and sometimes churn, and the receipt cannot tell them apart, so the
   * worker has to say which. Required by the proof check below, not by the schema:
   * a zero-net cut that omits it fails readiness with the numbers attached.
   */
  churnReason: Schema.optional(Schema.String),
})

const CompressionReceipt = Schema.Struct({
  phase: Schema.optional(Schema.String),
  compress: Schema.optional(Schema.Unknown),
})

const hasCompressionProof = async (input: {
  readonly id: string
  readonly home?: string | undefined
}): Promise<string | true> => {
  const names = (await readdir(receiptsDir(input)).catch(() => [])).filter((name) =>
    name.endsWith(".json"),
  )
  for (const name of names.sort((left, right) => right.localeCompare(left))) {
    const text = await readFile(join(receiptsDir(input), name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const decoded = Schema.decodeResult(Schema.fromJsonString(CompressionReceipt))(text)
    if (Result.isFailure(decoded)) continue
    if (decoded.success.phase !== "compress" || decoded.success.compress === undefined) continue
    const proof = Schema.decodeUnknownResult(CompressionProof)(decoded.success.compress)
    if (Result.isFailure(proof)) continue
    // A consolidation that removed nothing is a code motion wearing the name of a
    // cut. It may be the right motion, but it has to say so: the receipt is the
    // only place a later reader can find out, and a silent zero-net cut reads as
    // compression that worked.
    if (proof.success.consolidated > 0 && proof.success.locNet >= 0)
      return (
        "ChurnNotJustified: consolidated " +
        proof.success.consolidated +
        " at locNet " +
        proof.success.locNet +
        "; a cut that removes nothing must say what it bought in churnReason"
      )
    return true
  }
  return "CompressionProofRequired: a compress receipt must carry findingsBefore, findingsAfter, consolidated, deleted, locNet, and ruleGaps"
}

const failureTitles = (output: string): ReadonlyArray<string> => {
  const lines = output.split("\n")
  const titles: Array<string> = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ""
    if (/^\d+\)\s+\S/u.test(line)) {
      const next = lines[index + 1]?.trim() ?? ""
      titles.push(
        next === "" || /^(AssertionError|Error|TypeError|ReferenceError):/u.test(next)
          ? line
          : line + " — " + next,
      )
      continue
    }
    if (
      /^(FAIL|✗)\b/u.test(line) ||
      /^(AssertionError|Error|TypeError|ReferenceError):\s/u.test(line)
    )
      titles.push(line)
  }
  return [...new Set(titles)].slice(0, 24)
}

const failureKind = (exit: number, output: string): GateFailureKind => {
  if (exit === 0) return "ok"
  if (
    /(SyntaxError|Cannot find module|does not provide an export|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)/iu.test(
      output,
    )
  )
    return "load-error"
  if (/Timeout of \d+ms exceeded/iu.test(output)) return "test-timeout"
  return "failed"
}

const failureExcerpt = (output: string): string => {
  const lines = output.split("\n")
  const interesting = lines.filter((line) =>
    /(fail|error|assert|✗|not ok|failing|expected)/iu.test(line),
  )
  return (interesting.length === 0 ? lines : interesting).slice(0, 16).join("\n").slice(0, 1400)
}

const execAsync = promisify(exec)

/**
 * Run one gate without blocking the daemon.
 *
 * A landing gate is routinely minutes long; `spawnSync` froze every other workstream for the
 * duration. `exec` is asynchronous, and a timeout is the child being killed rather than an
 * `ETIMEDOUT` errno, so the classifier reads `killed` first.
 */
const runGate = async (input: {
  readonly workstream: Workstream
  readonly gate: { readonly name: string; readonly command: string }
  readonly timeoutMs: number
}): Promise<GateResult> => {
  const started = Date.now()
  const base = {
    name: input.gate.name,
    command: input.gate.command,
    durationMs: 0,
    timeoutMs: input.timeoutMs,
    // Which tree this verdict is about. A readiness run that reads CI mid-flight and a run that
    // reads it a minute later must not be indistinguishable after the fact.
    head: input.workstream.head,
  }
  try {
    const result = await execAsync(input.gate.command, {
      cwd: input.workstream.path,
      encoding: "utf8",
      // Every gate knows which workstream it runs for: a fixture or compose project must be
      // able to derive its own namespace instead of sharing a global one.
      env: {
        ...process.env,
        FACTORY_WORKSTREAM: input.workstream.id,
        FACTORY_GATE: input.gate.name,
        FACTORY_GATE_HEAD: input.workstream.head,
      },
      // The suite can print well over the 1 MB default; a full mocha block has to survive the
      // buffer or readiness cannot name the failing test.
      maxBuffer: 256 * 1024 * 1024,
      timeout: input.timeoutMs,
    })
    const output = ((result.stdout ?? "") + (result.stderr ?? "")).trim()
    return {
      ...base,
      exit: 0,
      durationMs: Date.now() - started,
      output: output.slice(-4000),
      failure: "",
      failureKind: "ok",
      failures: [],
    }
  } catch (error) {
    const failure = error as {
      readonly stdout?: string
      readonly stderr?: string
      readonly code?: number | null
      readonly killed?: boolean
    }
    const output = ((failure.stdout ?? "") + (failure.stderr ?? "")).trim()
    const code = typeof failure.code === "number" ? failure.code : -1
    return {
      ...base,
      exit: code,
      durationMs: Date.now() - started,
      output: output.slice(-4000),
      failure: failureExcerpt(output),
      failureKind: failure.killed === true ? "timeout" : failureKind(code, output),
      failures: failureTitles(output),
    }
  }
}

/**
 * Run the declared landing gates once, at the PR's real head. This is intentionally not part
 * of a pass: conformance is a landing gate, while the pass gate is the change's touched test.
 */
export const runReady = async (input: {
  readonly id: string
  readonly at: string
  readonly home?: string | undefined
  readonly timeoutMs?: number | undefined
}): Promise<ReadyResult> => {
  const lock = landingLock(input.home)
  const held = await readFile(lock, "utf8").catch(() => undefined)
  const heldPid = held === undefined ? NaN : Number(held)
  if (Number.isFinite(heldPid) && heldPid !== process.pid && alive(heldPid))
    return { ok: false, checks: [], reason: "ReadyBlocked: landing already running in " + heldPid }
  await writeFile(lock, JSON.stringify({ pid: process.pid, at: input.at, workstream: input.id }))
  try {
    return await runReadyInner(input)
  } finally {
    await rm(lock, { force: true })
  }
}

const runReadyInner = async (input: {
  readonly id: string
  readonly at: string
  readonly home?: string | undefined
  readonly timeoutMs?: number | undefined
}): Promise<ReadyResult> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined) return { ok: false, checks: [], reason: "WorkstreamNotFound" }
  // Operator directive (2026-12-03): stop spending passes on verification; it is the end-of-line
  // activity. Recorded as *skipped*, never as a green verdict — a gate that did not run must not
  // read like one that passed.
  if (process.env["FACTORY_READY_DISABLED"] === "1") {
    await writeWorkstream({
      home: input.home,
      record: {
        ...record,
        phase: "land",
        readiness: {
          at: input.at,
          ok: true,
          skipped: true,
          reason: "directive: verification is end-of-line; onReady gates suspended",
          checks: [],
          head: record.head,
        },
        updatedAt: input.at,
      },
    })
    return { ok: true, checks: [] }
  }
  const activity = await activityOf({ record, home: input.home, now: Date.parse(input.at) })
  if (activity.state === "working")
    return {
      ok: false,
      checks: [],
      reason: "ReadyBlocked: pass running on " + record.id,
    }
  if (record.phase === "reconcile" || record.phase === "build")
    return {
      ok: false,
      checks: [],
      reason: "CompressRequired: set phase compress and run the compression pass before ready",
    }
  const proof = await hasCompressionProof({ id: record.id, home: input.home })
  if (proof !== true)
    return {
      ok: false,
      checks: [],
      reason:
        typeof proof === "string"
          ? proof
          : "CompressionProofRequired: a compress receipt must carry findingsBefore, findingsAfter, consolidated, deleted, locNet, and ruleGaps",
    }
  if (record.delivery === "pr" && record.pr !== undefined) {
    const body = spawnSync(
      process.env.GH_BIN ?? "gh",
      ["pr", "view", String(record.pr), "--repo", record.repo, "--json", "body"],
      { cwd: record.path, encoding: "utf8" },
    )
    if (body.status !== 0)
      return { ok: false, checks: [], reason: "PrBodyUnreadable: cannot read PR #" + record.pr }
    const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(body.stdout)
    const text =
      Result.isSuccess(decoded) && typeof decoded.success === "object" && decoded.success !== null
        ? (decoded.success as { readonly body?: unknown }).body
        : undefined
    const description = typeof text === "string" ? text : ""
    const missing = ["## Summary", "## The walkthrough", "## For the code review"].filter(
      (heading) => !description.includes(heading),
    )
    const hasVisual =
      /!\[[^\]]*\]\([^)]+\)/u.test(description) ||
      /<img\s/iu.test(description) ||
      /(user-attachments|private-user-images|raw\.githubusercontent\.com)/u.test(description)
    const visualPending =
      /captures?\s+(are\s+)?(not attached|pending)/iu.test(description) ||
      /visuals?\s+(are\s+)?(not attached|pending)/iu.test(description)
    if (description.trim().length < 1200 || missing.length > 0 || (!hasVisual && !visualPending))
      return {
        ok: false,
        checks: [],
        reason:
          "PrBodyRequired: the PR description must follow the #1862 handoff shape" +
          (missing.length === 0 ? "" : " (missing " + missing.join(", ") + ")") +
          (hasVisual || visualPending
            ? " and be substantive"
            : " and either show a visual or say why captures are pending"),
      }
  }
  const gates = record.gates?.onReady ?? []
  if (gates.length === 0)
    return { ok: false, checks: [], reason: "NoOnReadyGates: declare gates.onReady" }
  // A readiness check here was run on this host by this pass, not by CI: say so, because a
  // path-filtered workflow never produces a REST verdict and 'ready' on such a branch means a
  // human ran it. A CI-derived readiness (watch/check events) stamps source: "ci".
  const checks: Array<GateResult> = []
  for (const gate of gates)
    checks.push({
      ...(await runGate({ workstream: record, gate, timeoutMs: input.timeoutMs ?? 900_000 })),
      source: "local",
    })
  const ok = checks.every((check) => check.exit === 0)
  await writeWorkstream({
    home: input.home,
    record: {
      ...record,
      phase: ok ? "land" : record.phase,
      readiness: { at: input.at, ok, checks, head: record.head },
      updatedAt: input.at,
    },
  })
  const readyKey = String(record.pr ?? "trunk") + "-" + record.head.slice(0, 12)
  const id = "desk-" + record.id + (ok ? "-ready-" + readyKey : "-gate-" + Date.parse(input.at))
  if (ok) {
    const marked =
      record.delivery === "pr" && record.pr !== undefined
        ? spawnSync(
            process.env.GH_BIN ?? "gh",
            ["pr", "ready", String(record.pr), "--repo", record.repo],
            {
              cwd: record.path,
              encoding: "utf8",
            },
          )
        : undefined
    await raiseDesk({
      home: input.home,
      item: {
        id,
        workstream: record.id,
        kind: "decision",
        // A trunk workstream has no PR; saying "PR #" with an empty number is a lie the
        // operator has to decode.
        title:
          record.delivery === "pr" && record.pr !== undefined
            ? "Ready for review PR #" + record.pr
            : "Ready to land " + record.branch,
        body:
          (record.delivery === "pr" && record.pr !== undefined
            ? "Every onReady gate passed at the landing head. The PR is ready for human review; merging is a separate human act."
            : "Every onReady gate passed at the landing head. " +
              record.branch +
              " is ready to land; merging is a separate human act.") +
          (marked === undefined || marked.status === 0
            ? ""
            : "\n\nThe PR could not be marked ready for review: " +
              (marked.stderr ?? marked.stdout ?? "")),
        choices: ["done", "continue"],
        route: "live",
        at: input.at,
      },
    })
  } else {
    const failed = checks.filter((check) => check.exit !== 0)
    const task = [
      "Landing gate failed. Fix only these failures, then commit, push, and stop.",
      "Do not run the gates in this build pass; `factory ready` will re-run them.",
      "",
      ...failed.map(
        (check) =>
          "- " +
          check.name +
          " (exit " +
          check.exit +
          ", " +
          check.failureKind +
          "): " +
          check.command +
          (check.failureKind === "timeout"
            ? "\n  timed out after " +
              Math.round(check.durationMs / 1000) +
              "s (cap " +
              Math.round(check.timeoutMs / 1000) +
              "s)"
            : "") +
          "\n  " +
          (check.failures.length === 0
            ? check.failure
            : "Failing tests:\n" + check.failures.map((title) => "  " + title).join("\n")),
      ),
    ].join("\n")
    await appendEvent({
      id: record.id,
      home: input.home,
      event: {
        id: "ready-fix-" + Date.parse(input.at),
        kind: "task",
        at: input.at,
        payload: { task },
        status: "pending",
      },
    })
  }
  return { ok, checks }
}
