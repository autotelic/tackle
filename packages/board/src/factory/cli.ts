import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { Effect } from "effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { adopt } from "./adopt.ts"
import {
  checkRepositoryCredentials,
  CredentialKind,
  leaseFor,
  listCredentials,
  prepareWorkstreamCredentials,
  removeCredential,
  setCredential,
  setGrants,
  grantsFor,
  writeLease,
} from "./executor.ts"
import { branchGuard } from "./branch.ts"
import { servedStatus, waitForAttention, type Served } from "./attention.ts"
import {
  appendEvent,
  claimEvent,
  amendEvent,
  consumeEvents,
  isSource,
  provenanceOf,
  readEvents,
  type Provenance,
} from "./events.ts"
import {
  briefNeedsGates,
  briefNotCodeShaped,
  namedTickets,
  parseBullets,
  queueTasks,
  secondTickets,
} from "./intake.ts"
import { heldBy, type WorkstreamTruth } from "./truth.ts"
import { runPass } from "./kernel.ts"
import {
  bindBench,
  defaultNotifyOutcomes,
  Gates,
  listWorkstreams,
  NotifyOutcome,
  Phase,
  readWorkstream,
  writeWorkstream,
  type Notify,
  type Workstream,
} from "./store.ts"
import { attentionText, sendSession } from "./notify.ts"
import { factoryHome } from "./store.ts"
import { deliverReport, fingerprintOf, ReportKind, writeReport, type Report } from "./report.ts"
import {
  answerDesk,
  listDesk,
  raiseDesk,
  readAnswer,
  readDesk,
  withdrawDesk,
  type DeskItem,
} from "./desk.ts"
import { appendSteer, readSteer, steerDir, steerFile, steerNotes } from "./steer.ts"
import {
  CandidateEnvironmentRefused,
  createCandidateEnvironment,
  listCandidateEnvironments,
  registerCandidateEnvironment,
  setCandidateEnvironmentState,
} from "./candidate-environments.ts"
import { runDaemon, startDaemon, stopDaemon } from "./daemon.ts"
import { createInterface } from "node:readline/promises"
import { runReady } from "./ready.ts"
import { openWorkstreamConversation } from "./conversation.ts"
import { readTelemetry } from "./telemetry.ts"
import { readUsage, renderUsage, usageJson } from "./usage.ts"
import { fleetJson, fleetView, renderFleet } from "./fleet.ts"
import {
  downHostServices,
  environmentDir,
  environmentLine,
  parseServiceSpec,
  upHostServices,
} from "./services.ts"
import {
  createPreview,
  listPreviews,
  PreviewRefused,
  removePreviewRoute,
  setPreviewPinned,
  sweepIdlePreviews,
  touchPreview,
} from "./preview.ts"
import { ignoredBy, watchOnce } from "./watch.ts"
import { doctor, doctorJson, renderDoctor } from "./doctor.ts"
import { defaultPortRange, ensureBench, type BenchAttributes } from "../provider/bench.ts"
import { makeMsb, msbRunner, type Msb, type MsbError } from "../provider/msb.ts"
import { leasePort, type PortConflict } from "../provider/ports.ts"
import { recordOf, upsertRoute } from "../provider/routes.ts"
import type { BenchProps } from "../provider/spec.ts"

const usage = [
  "factory — adopt in-flight work as durable workstreams",
  "",
  "Usage:",
  "  factory adopt --path <worktree> --project <linear> --label <label> [--pr <n> | --delivery trunk] [--reports <dir>] [--repo <owner/name>] [--room <id> --room-root <path>] [--notify <session> [--notify-outcomes done,blocked,gate,failed] [--notify-transport intercom|board]] [--phase reconcile|build|compress|land] [--id <id>] [--worker <command>]",
  "  factory status [--json] [--wait <seconds>]",
  "  factory conversation --id <id> [--code <source>] [--generation <g>] [--save] [--json]",
  "  factory credentials list [--json]",
  "  factory credentials set --id <id> --kind github|opencode|mcp|service|generic --env NAME[=HOST] [--env ...] [--description <text>]",
  "  factory credentials remove --id <id>",
  "  factory credentials check --path <repo> [--json]",
  "  factory grant set --workstream <id> --credential <id> [--credential ...]",
  "  factory grant list --workstream <id> [--json]",
  "  factory grant revoke --workstream <id> --credential <id>",
  "  factory executor prepare --id <id>",
  "  factory executor lease --id <id> [--ttl <seconds>] [--out <file>]",
  "  factory telemetry [--since <iso>] [--json] [--check]",
  "  factory usage [--json]",
  "  factory fleet [--json]",
  "  factory doctor [--id <id>] [--json]   (bench, disk, key, slots, daemons, locks)",
  "  factory event --id <id> --kind <kind> [--payload <json>] [--at <iso>] [--source linear|chat|signal --ref <ref> --title <text> --evidence <passage>]",
  "  factory queue --id <id> [--text <brief> | --text - (stdin) | --file <path>] [--split] [--source chat|signal] [--at <iso>]",
  "  factory event retire --id <id> --event <event-id>",
  "  factory event amend --id <id> --event <event-id|prefix> (--text <t> | --text - | --file <path>)",
  "  factory fixture --id <id> --port <n> [--host <h>] [--start <command>] | --clear",
  "  factory merge-after --id <id> --after <pr> [--after <pr> …]   (empty clears: merges any time)",
  "  factory event resolve --id <id> --event <event-id> --reason <text>",
  "  factory adopt-commits --id <id> --from <ref> --commits <sha,sha> [--policy keep-parent|prefer-source] --expected-head <sha>",
  "  factory run --id <id> --worker <command> [--event <event-id>] [--at <iso>]",
  "  factory watch --id <id> --worker <command> [--once] [--interval <ms>]",
  "  factory report --workstream <id> --kind <kind> --command <cmd> --expected <text> --actual <text> [--output <text>] [--blocked] [--deliver <session>]",
  "  factory phase --id <id> --set reconcile|build|compress|land|blocked|done [--answer <desk-answer.json>]",
  "  factory ready --id <id> [--at <iso>] [--timeout <ms>]",
  "  factory compress --id <id> [--task <text>] [--answer <desk-answer.json>]",
  "  factory gates --id <id> --file <gates.json>",
  "  factory notify --id <id> --session <session> [--outcomes done,blocked,gate,failed] [--transport intercom|board]",
  "  factory notify --id <id> --clear",
  "  factory attention --id <id> [--id <id> ...] [--session <session>] [--once] [--heartbeat] [--heartbeat-for <id>] [--interval <ms>] [--max-interval <ms>]",
  "  factory conventions --id <id> [--path AGENTS.md]",
  "  factory retire --id <id> [--close-pr]",
  "  factory ignore --id <id> [--kind linear:issue:*] [--reason <text>] [--by <who>] [--off]",
  "  factory dirty --id <id> [--observe]",
  "      suppressed events are not deleted: --off queues them on the next poll",
  "  factory daemon start --worker <command> [--interval <ms>]",
  "  factory daemon run --worker <command> [--interval <ms>]",
  "  factory daemon stop",
  "  factory link --id <id> --linear-url <https://linear.app/...>",
  "  factory guard [--path <dir>]",
  "  factory worker --id <id> --worker <command|intercom:session>",
  "  factory bench up --id <id> [--bench <name>] --golden <golden> [--image <image>] [--backend local|archil|e2b] [--arch arm64|amd64] [--port <n>] [--domain <d>] [--env-file <path>] [--seed <cmd> ...] [--boot <cmd> ...] [--front-door <guest:app>] [--cpus <n>] [--memory <mib>] [--root-disk <mib>]",
  "      forks or leases the bench, installs its env, seeds and boots it, then binds the workstream and writes the route",
  "  factory bench --id <id> --bench <name> [--backend local|archil|e2b] [--arch arm64|amd64] --port <n> [--domain <d>]",
  "      bind only: records a bench the control repo already deployed",
  "  factory room --id <id> --room <room-id> --room-root <path>",
  "  factory cursor --id <id> --github <iso> --linear <iso>",
  "  factory budget --id <id> [--passes-per-phase <n>] [--wall-minutes <n>]",
  "  factory desk list [--json]",
  "  factory desk answer --item <id> --choice <choice> --by <did-or-name>",
  "  factory desk raise --workstream <id> --title <text> [--body <text>] [--choices <a,b>] [--route live|github|slack]",
  "  factory desk withdraw --item <id> --by <did-or-name> --reason <text>",
  "  factory steer --id <id> --text <text> [--by <did-or-name>] [--json]",
  "  factory steer show --id <id> | steer clear --id <id> [--before <iso>]",
  "  factory steer show --id <id>",
  "  factory steer list",
  "  factory candidate new --workstream <id> [--label <text>] [--root .room]",
  "  factory candidate register --workstream <id> --label <text> --path <dir> --branch <branch> [--head <sha>] [--room <id>]",
  "  factory candidate list [--workstream <id>] [--json]",
  "  factory candidate promote --id <id>",
  "  factory candidate drop --id <id>",
  "  factory up --id <id> --service ui|rest|db|proxy=<command> [--service ...] [--health <path>] [--json]",
  "  factory down --id <id> [--json]",
  "  factory preview --id <id> [--ttl <seconds>] [--pin | --unpin] [--touch] [--json]",
  "  factory preview list [--json]",
  "  factory preview sweep [--json]",
  "",
  "FACTORY_HOME defaults to ~/.factory; records live outside the governed repository.",
].join("\n")

/**
 * The commit a workstream's most recent compression cut read.
 *
 * A cut is worth running only against a head that moved since the last one; the
 * receipt records the commit it ran at, so this is the cheapest possible guard
 * against re-reading the same tree and calling the result compression.
 */
const lastCompressAt = async (id: string): Promise<string | undefined> => {
  const dir = join(
    process.env["FACTORY_HOME"] ?? join(process.env["HOME"] ?? ".", ".factory"),
    "workstreams",
    id + ".receipts",
  )
  const names = (await readdir(dir).catch(() => [] as Array<string>)).filter((name) =>
    name.endsWith(".json"),
  )
  for (const name of names.sort((left, right) => right.localeCompare(left))) {
    const text = await readFile(join(dir, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    const decoded = Schema.decodeUnknownResult(
      Schema.Struct({
        commit: Schema.optional(Schema.String),
        compress: Schema.optional(Schema.Unknown),
      }),
    )(
      Result.match(Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(text), {
        onFailure: () => undefined,
        onSuccess: (value) => value,
      }),
    )
    if (Result.isFailure(decoded)) continue
    if (decoded.success.compress === undefined) continue
    return decoded.success.commit
  }
  return undefined
}

const writeOperator = async (input: {
  readonly record: Workstream
  readonly home?: string | undefined
  readonly control?: true | undefined
}): Promise<void> => writeWorkstream({ ...input, control: true })

/** Read a brief piped on stdin, so a shell never interprets its text. */
const readStdin = async (): Promise<string> => {
  const chunks: Array<Buffer> = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString("utf8")
}

const fail = (message: string): never => {
  console.error("factory: " + message)
  process.exit(1)
}

/**
 * Whether a phase-gate answer is consent.
 *
 * A gate card may be raised by a human with its own words (`factory desk raise --choices
 * go,hold`). The answer is stored as `go`, and `factory phase --answer <item>` is the second half
 * of that one gesture; the card's vocabulary need not be the phase command's. Test the answer's
 * meaning instead of demanding the canonical words again, while `defer` and `hold` stay refusals.
 */
const acceptsPhase = (choice: string): boolean =>
  ["accept", "accept-and-continue", "apply-evidenced", "resume", "go", "yes", "approve"].includes(
    choice.trim().toLowerCase(),
  )

const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "") || "workstream"

/**
 * Parse a bench env file without ever printing a value.
 *
 * The file is the same KEY=VALUE contract `benches/seed.sh` sources. Values are secrets often
 * enough that a malformed line is reported by line number only; a decoded map is passed to the
 * provider, which encodes it out of argv.
 */
export const parseBenchEnv = (text: string): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/u, "").trim()
    if (line === "" || line.startsWith("#")) continue
    const separator = line.indexOf("=")
    if (separator <= 0) throw new Error("line " + (index + 1) + " is not KEY=VALUE")
    const key = line.slice(0, separator).trim()
    if (!/^[A-Z_][A-Z0-9_]*$/u.test(key))
      throw new Error("line " + (index + 1) + " has an invalid key")
    env[key] = line.slice(separator + 1)
  }
  return env
}

const messageOf = (cause: unknown): string =>
  cause instanceof Error
    ? cause.message
    : typeof cause === "object" && cause !== null && "message" in cause
      ? String((cause as { readonly message: unknown }).message)
      : String(cause)

export interface BenchCommandDeps {
  readonly msb?: Msb | undefined
  /** The module seams a test replaces; the real command uses these defaults. */
  readonly ensure?:
    | ((
        msb: Msb,
        spec: BenchProps,
      ) => Effect.Effect<BenchAttributes, MsbError | PortConflict>)
    | undefined
  readonly bind?: typeof bindBench | undefined
  readonly read?: typeof readWorkstream | undefined
  readonly route?: typeof upsertRoute | undefined
}

/**
 * `factory bench up` ensures a bench before it binds; `factory bench` stays the bind-only form
 * for a bench the control repo already deployed.
 *
 * A bench is still not one per workstream: `--bench` defaults to the workstream id but may name
 * any sandbox. The port is leased by the provider unless the caller fixes one.
 */
export const benchCommand = async (
  argv: ReadonlyArray<string>,
  deps: BenchCommandDeps = {},
): Promise<void> => {
  const up = argv[0] === "up"
  const parsed = parseArgs({
    args: up ? argv.slice(1) : argv,
    options: {
      id: { type: "string" },
      bench: { type: "string" },
      golden: { type: "string" },
      image: { type: "string" },
      backend: { type: "string" },
      arch: { type: "string" },
      port: { type: "string" },
      domain: { type: "string" },
      "env-file": { type: "string" },
      seed: { type: "string", multiple: true, default: [] },
      boot: { type: "string", multiple: true, default: [] },
      "front-door": { type: "string" },
      cpus: { type: "string" },
      memory: { type: "string" },
      "root-disk": { type: "string" },
    },
    allowPositionals: false,
  })
  const { id } = parsed.values
  if (id === undefined) return fail("bench needs --id (see factory --help)")
  const bench = parsed.values.bench ?? id
  const backend = parsed.values.backend ?? "local"
  if (backend !== "local" && backend !== "archil" && backend !== "e2b")
    return fail("bench --backend is local, archil or e2b")
  const arch = parsed.values.arch ?? "arm64"
  if (arch !== "arm64" && arch !== "amd64") return fail("bench --arch is arm64 or amd64")
  const port = parsed.values.port === undefined ? undefined : Number(parsed.values.port)
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535))
    return fail("bench --port must be between 1 and 65535")
  const domain = parsed.values.domain

  if (!up) {
    if (port === undefined)
      return fail("bench needs --port between 1 and 65535 (use `factory bench up` to lease one)")
    const bound = await (deps.bind ?? bindBench)({
      id,
      bench: {
        id: bench,
        backend,
        arch,
        hostPort: port,
        ...(domain === undefined ? {} : { domain }),
      },
    })
    if (bound === undefined) return fail("WorkstreamNotFound")
    console.log("factory: " + bound.id + " bench " + bench + " on " + backend + ":" + port)
    return
  }

  const golden = parsed.values.golden
  const msb = deps.msb ?? makeMsb({ runner: msbRunner() })
  if (golden === undefined) {
    // A stopped bench can be started without its golden; only a missing one needs a source.
    const existing = await Effect.runPromise(msb.inspect(bench)).catch((cause) =>
      fail("bench up: " + messageOf(cause)),
    )
    if (existing === undefined)
      return fail("bench up needs --golden (the golden to fork or restore)")
  }
  const image = parsed.values.image ?? "node:26-bookworm"
  const cpus = parsed.values.cpus === undefined ? 2 : Number(parsed.values.cpus)
  if (!Number.isInteger(cpus) || cpus < 1) return fail("bench --cpus must be a positive integer")
  const memoryMib = parsed.values.memory === undefined ? 2048 : Number(parsed.values.memory)
  if (!Number.isInteger(memoryMib) || memoryMib < 1)
    return fail("bench --memory must be a positive integer of MiB")
  const rootDiskMib =
    parsed.values["root-disk"] === undefined ? 8192 : Number(parsed.values["root-disk"])
  if (!Number.isInteger(rootDiskMib) || rootDiskMib < 1)
    return fail("bench --root-disk must be a positive integer of MiB")

  let frontDoor: BenchProps["frontDoor"]
  if (parsed.values["front-door"] !== undefined) {
    const parts = parsed.values["front-door"].split(":")
    const guestPort = Number(parts[0])
    const appPort = Number(parts[1])
    if (
      parts.length !== 2 ||
      !Number.isInteger(guestPort) ||
      !Number.isInteger(appPort) ||
      guestPort < 1 ||
      guestPort > 65_535 ||
      appPort < 1 ||
      appPort > 65_535
    )
      return fail("bench --front-door is <guestPort:appPort>")
    frontDoor = { guestPort, appPort }
  }

  let env: Record<string, string> | undefined
  const envFile = parsed.values["env-file"]
  if (envFile !== undefined) {
    // oxlint-disable-next-line plumb-effect/no-try-catch -- the CLI reads its own input file and reports a refusal
    try {
      env = parseBenchEnv(await readFile(envFile, "utf8"))
    } catch (cause) {
      return fail("bench --env-file " + envFile + ": " + messageOf(cause))
    }
  }

  // The lease is needed before ensureBench only when the env file must carry the published port:
  // ensureBench writes /etc/bench/env.sh before it seeds, so CONSTRAINT_PORT cannot be added
  // after it returns. Without an env file, the provider leases and returns the port itself.
  let hostPort = port
  if (env !== undefined && env["CONSTRAINT_PORT"] === undefined) {
    if (hostPort === undefined) {
      // oxlint-disable-next-line plumb-effect/no-try-catch -- a full lease range is a refusal the CLI prints
      try {
        hostPort = (await leasePort({ home: factoryHome(), id: bench, range: defaultPortRange }))
          .port
      } catch (cause) {
        return fail("bench port lease: " + messageOf(cause))
      }
    }
    env = { ...env, CONSTRAINT_PORT: String(hostPort) }
  }

  const record = await (deps.read ?? readWorkstream)({ id })
  if (record === undefined) return fail("WorkstreamNotFound")

  const spec: BenchProps = {
    id: bench,
    golden: golden ?? bench,
    image,
    repo: { url: record.repo, sha: record.head },
    backend,
    arch,
    ...(hostPort === undefined ? {} : { hostPort }),
    ...(domain === undefined ? {} : { domain }),
    ...(env === undefined ? {} : { env }),
    ...(parsed.values.seed.length === 0 ? {} : { seed: parsed.values.seed }),
    ...(parsed.values.boot.length === 0 ? {} : { boot: parsed.values.boot }),
    ...(frontDoor === undefined ? {} : { frontDoor }),
    resources: { cpus, memoryMib, rootDiskMib },
    snapshots: { maxFilesystemStateMib: 64 },
  }

  const attributes = await Effect.runPromise(
    (deps.ensure ?? ensureBench)(msb, spec),
  ).catch((cause) => fail("bench up: " + messageOf(cause)))

  const bound = await (deps.bind ?? bindBench)({
    id,
    bench: {
      id: bench,
      backend,
      arch,
      hostPort: attributes.hostPort,
      ...(domain === undefined ? {} : { domain }),
    },
  })
  if (bound === undefined) return fail("WorkstreamNotFound")

  // The route is the proxy's view of the bench, so it goes through the same recordOf/upsertRoute
  // path as the stack provider. A bench that is up but not yet answering is retained without a
  // row; the next reconcile writes it.
  const route = recordOf({
    id: bench,
    backend,
    preview:
      backend === "local"
        ? { kind: "hostPort", host: domain ?? "127.0.0.1", port: attributes.hostPort }
        : { kind: "providerUrl", url: attributes.url },
  })
  if (route !== undefined)
    await (deps.route ?? upsertRoute)(route).catch((cause) =>
      console.error("factory: bench route not written: " + messageOf(cause)),
    )
  console.log(
    "factory: " + bound.id + " bench " + bench + " up on " + backend + ":" + attributes.hostPort,
  )
}

/**
 * One line per workstream; a busy or held record must not read as idle.
 *
 * The first six fields are the record's own. The rest are the derived truth. The pass and the
 * queue are printed even when they say zero, because "nothing queued" and "nobody looked" are
 * different facts; the desk id and the hold appear only when there is one.
 */
const statusLine = (record: Workstream, truth: WorkstreamTruth): string =>
  [
    record.id,
    record.project,
    record.delivery === "trunk" || record.pr === undefined ? "delivery trunk" : "PR " + record.pr,
    record.phase,
    record.path,
    "checkpoint " + record.checkpoint.sha.slice(0, 8),
    ...(truth.running === null
      ? truth.lastReceipt === null
        ? []
        : [
            "pass " +
              truth.lastReceipt.pass +
              " " +
              // A receipt that says `running` with no live process is a writer that died
              // before it finished. Printing the word again is how a finished pass read as busy.
              (truth.lastReceipt.status === "running" ? "interrupted" : truth.lastReceipt.status) +
              " " +
              truth.lastReceipt.at.slice(11, 19) +
              (truth.lastReceipt.durationMs === undefined
                ? ""
                : " " + Math.round(truth.lastReceipt.durationMs / 1000) + "s"),
          ]
      : [
          "running pass " +
            truth.running.pass +
            " pid " +
            (truth.running.pid ?? "unknown") +
            " since " +
            truth.running.startedAt.slice(11, 19),
        ]),
    "pending " + truth.pendingEvents,
    ...(truth.nextEvent === null
      ? []
      : ["next " + truth.nextEvent.kind + " " + truth.nextEvent.id]),
    ...(truth.openDesk === null ? [] : ["desk " + truth.openDesk.id]),
    ...(truth.held === null
      ? []
      : [
          "held: " +
            truth.held.reason +
            (truth.held.deskId === null ? "" : " " + truth.held.deskId),
        ]),
  ].join("  ")

const main = async (argv: ReadonlyArray<string>): Promise<void> => {
  const command = argv[0]
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(usage)
    return
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    // `factory <cmd> --help` used to die as an unknown option. Answer with the command's own
    // lines; the full table is one command away.
    const lines = usage.split("\n").filter((entry) => entry.trim().split(/\s+/u)[1] === command)
    console.log(
      lines.length === 0 ? usage : lines.join("\n") + "\n\nsee factory --help for the rest",
    )
    return
  }

  if (command === "up" || command === "down") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        service: { type: "string", multiple: true, default: [] },
        health: { type: "string" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail(command + " needs --id (see factory --help)")
    const id = parsed.values.id
    if (command === "down") {
      const stopped = await downHostServices({ id })
      if (stopped === undefined) return fail("no host services recorded for " + id)
      // The record keeps its URL for history, but the proxy must stop resolving a stopped stack.
      await removePreviewRoute({ id })
      console.log(
        parsed.values.json
          ? JSON.stringify(stopped, null, 2)
          : "factory: " + environmentLine(stopped),
      )
      return
    }
    // Declarations are keyed by port field: the number always comes from the block the
    // workstream reserved, so `up` cannot be talked into a port the workstream does not own.
    const services = parsed.values.service.map(parseServiceSpec)
    if (services.length === 0)
      return fail("up needs at least one --service <field>=<command> (see factory --help)")
    const record = await upHostServices({ id, services, healthPath: parsed.values.health })
    console.log(
      parsed.values.json
        ? JSON.stringify(record, null, 2)
        : "factory: " + environmentLine(record) + "  logs " + environmentDir(),
    )
    return
  }

  if (command === "preview") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        ttl: { type: "string" },
        "token-command": { type: "string" },
        pin: { type: "boolean", default: false },
        unpin: { type: "boolean", default: false },
        touch: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: true,
    })
    const sub = parsed.positionals[0]
    const refuse = (error: unknown): never => {
      // A refusal is the contract here, not a crash: name the missing fact and exit non-zero.
      if (error instanceof PreviewRefused) {
        console.error("factory: preview refused: " + error.reason)
        process.exitCode = 1
      }
      throw error
    }

    if (sub === "list" || sub === "sweep") {
      if (sub === "list") {
        const previews = await listPreviews()
        console.log(
          parsed.values.json
            ? JSON.stringify(previews, null, 2)
            : previews.length === 0
              ? "factory: no previews"
              : previews
                  .map(
                    (preview) =>
                      preview.workstream + "  " + preview.url + (preview.pinned ? "  pinned" : ""),
                  )
                  .join("\n"),
        )
      } else {
        const stopped = await sweepIdlePreviews()
        console.log(
          parsed.values.json
            ? JSON.stringify(stopped, null, 2)
            : stopped.length === 0
              ? "factory: no idle previews"
              : "factory: stopped " + stopped.join(" "),
        )
      }
      return
    }

    if (parsed.values.id === undefined)
      return fail("preview needs --id <id>, or a list/sweep subcommand (see factory --help)")
    const id = parsed.values.id
    const ttl = parsed.values.ttl === undefined ? undefined : Number(parsed.values.ttl)
    if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0))
      return fail("--ttl must be a positive number of seconds")

    try {
      const preview = parsed.values.touch
        ? await touchPreview({ id })
        : parsed.values.pin || parsed.values.unpin
          ? await setPreviewPinned({ id, pinned: parsed.values.pin })
          : await createPreview({
              id,
              idleTtlSeconds: ttl,
              pin: parsed.values.pin,
            })
      console.log(
        parsed.values.json
          ? JSON.stringify(preview, null, 2)
          : "factory: " +
              preview.url +
              "\n  " +
              (preview.pinned ? "pinned" : "idle TTL " + String(preview.idleTtlSeconds) + "s") +
              "  expires " +
              (preview.expiresAt ?? "never"),
      )
    } catch (error) {
      return refuse(error)
    }
    return
  }

  if (command === "telemetry") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        since: { type: "string" },
        json: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    const since = parsed.values.since ?? new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
    if (Number.isNaN(Date.parse(since))) return fail("--since must be an ISO instant")
    const sessions = await readTelemetry({ since })
    const browserCalls = sessions.filter((session) => session.linearBrowserCalls > 0)
    if (parsed.values.check && browserCalls.length > 0) {
      for (const session of browserCalls)
        console.error(
          "factory: " +
            session.workstream +
            " opened Linear in browse " +
            String(session.linearBrowserCalls) +
            " time(s) at " +
            session.startedAt,
        )
      process.exitCode = 1
    }
    if (parsed.values.json) {
      console.log(JSON.stringify(sessions, null, 2))
      return
    }
    for (const session of sessions)
      console.log(
        [
          session.workstream.padEnd(26),
          session.startedAt.slice(11, 19),
          String(session.wallSeconds).padStart(5) + "s wall",
          String(session.modelSeconds).padStart(5) + "s model",
          String(session.toolSeconds).padStart(5) + "s tool",
          String(session.toolCalls).padStart(3) + " calls",
          String(session.measurementCalls).padStart(3) + " measure",
          String(session.editCalls).padStart(3) + " edit",
          String(session.commits).padStart(3) + " commit",
          String(session.linearBrowserCalls).padStart(3) + " linear-web",
          "$" + session.costUsd.toFixed(3),
        ].join("  "),
      )
    return
  }

  if (command === "usage") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    })
    const result = await readUsage(
      process.env.FACTORY_USAGE_URL === undefined ? {} : { url: process.env.FACTORY_USAGE_URL },
    )
    if (parsed.values.json) {
      console.log(usageJson(result))
    } else {
      console.log(renderUsage(result))
    }
    // A meter read is a report, not a gate: the caller decides what a percentage means.
    return
  }

  if (command === "doctor") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, json: { type: "boolean", default: false } },
      allowPositionals: false,
    })
    const report = await doctor({ id: parsed.values.id })
    console.log(parsed.values.json ? doctorJson(report) : renderDoctor(report))
    if (!report.ok) process.exitCode = 1
    return
  }

  if (command === "fleet") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { json: { type: "boolean", default: false } },
      allowPositionals: false,
    })
    // A view: one read of the slots, the logs and the meters, then print. It schedules nothing.
    const view = await fleetView()
    console.log(parsed.values.json ? fleetJson(view) : renderFleet(view))
    return
  }

  if (command === "conversation") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        code: { type: "string" },
        generation: { type: "string" },
        save: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    const id = parsed.values.id
    if (id === undefined) return fail("conversation needs --id (see factory --help)")
    const opened = await openWorkstreamConversation({
      id,
      generation: parsed.values.generation,
    })
    if (!opened.ok) return fail(opened.reason)
    const evaluate = async (code: string): Promise<void> => {
      const result = await opened.session.evaluate(code)
      console.log(JSON.stringify(result, null, parsed.values.json ? 2 : 0))
    }
    if (parsed.values.code !== undefined) {
      await evaluate(parsed.values.code)
    } else {
      const lines = createInterface({ input: process.stdin, output: process.stdout })
      for await (const line of lines) if (line.trim() !== "") await evaluate(line)
    }
    if (parsed.values.save) await opened.session.save()
    return
  }

  if (command === "status") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        json: { type: "boolean", default: false },
        wait: { type: "string" },
      },
      allowPositionals: false,
    })
    // One stdout document per invocation, so a pipeline can decode it. A JSON reader that
    // wants to wait owns its own loop; the wait's own contract is the readable status.
    if (parsed.values.wait !== undefined && parsed.values.json)
      return fail("--wait prints the text status; a JSON reader owns its own loop")
    const seconds = parsed.values.wait === undefined ? undefined : Number(parsed.values.wait)
    if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1))
      return fail("--wait must be a positive integer of seconds")
    const { rows, desk } = await servedStatus()
    const print = (served: ReadonlyArray<Served>, items: ReadonlyArray<DeskItem>) => {
      for (const { record, truth } of served) console.log(statusLine(record, truth))
      for (const item of items)
        console.log("desk " + item.id + "  " + item.workstream + "  " + item.title)
    }
    // The array is the contract: a consumer that reads records keeps reading records, and the
    // truth arrives as fields rather than as a wrapper it would have to learn.
    if (parsed.values.json) {
      console.log(
        JSON.stringify(
          rows.map(({ record, truth }) => ({ ...record, ...truth })),
          null,
          2,
        ),
      )
      return
    }
    if (seconds === undefined) {
      print(rows, desk)
      return
    }
    // Print the state the chief starts from, then wait. The wait prints the truth that woke it,
    // or says that nothing did; it writes nothing, so a chief can repeat it without a marker.
    print(rows, desk)
    const waited = await waitForAttention({ seconds })
    if (!waited.changed) {
      console.log(
        "factory: attention unchanged after " +
          Math.round(waited.waitedMs / 1000) +
          "s (" +
          waited.polls +
          " polls)",
      )
      return
    }
    print(waited.status.rows, waited.status.desk)
    console.log(
      "factory: attention changed after " +
        Math.round(waited.waitedMs / 1000) +
        "s (" +
        waited.polls +
        " polls)",
    )
    return
  }

  if (command === "candidate") {
    const verb = argv[1]
    // One refusal path for every verb: the store names what it would not write, and the CLI
    // prints that rather than a stack trace a human would have to decode.
    const refused = (cause: unknown): never =>
      fail(cause instanceof CandidateEnvironmentRefused ? cause.detail : String(cause))
    if (verb === "list") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { workstream: { type: "string" }, json: { type: "boolean", default: false } },
        allowPositionals: false,
      })
      const records = await listCandidateEnvironments({ workstream: parsed.values.workstream })
      if (parsed.values.json) {
        console.log(JSON.stringify(records, null, 2))
        return
      }
      for (const record of records)
        console.log(
          [
            record.workstream,
            record.id,
            record.state,
            record.branch,
            record.head.slice(0, 8),
            record.path,
          ].join("  "),
        )
      return
    }
    if (verb === "new") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          workstream: { type: "string" },
          label: { type: "string", default: "candidate" },
          root: { type: "string", default: ".room" },
        },
        allowPositionals: false,
      })
      if (parsed.values.workstream === undefined)
        return fail("candidate new needs --workstream (see factory --help)")
      const record = await createCandidateEnvironment({
        workstream: parsed.values.workstream,
        label: parsed.values.label,
        roomRoot: parsed.values.root,
      }).catch(refused)
      console.log("factory: candidate " + record.id + " " + record.state + " at " + record.path)
      return
    }
    if (verb === "register") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          workstream: { type: "string" },
          label: { type: "string" },
          path: { type: "string" },
          branch: { type: "string" },
          head: { type: "string" },
          room: { type: "string" },
        },
        allowPositionals: false,
      })
      const values = parsed.values
      if (
        values.workstream === undefined ||
        values.label === undefined ||
        values.path === undefined ||
        values.branch === undefined
      )
        return fail("candidate register needs --workstream, --label, --path and --branch")
      const record = await registerCandidateEnvironment({
        workstream: values.workstream,
        label: values.label,
        path: values.path,
        branch: values.branch,
        head: values.head ?? (await readWorkstream({ id: values.workstream }))?.head ?? "",
        room: values.room,
      }).catch(refused)
      console.log("factory: candidate " + record.id + " registered at " + record.path)
      return
    }
    if (verb === "promote" || verb === "drop") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { id: { type: "string" } },
        allowPositionals: false,
      })
      if (parsed.values.id === undefined) return fail("candidate " + verb + " needs --id")
      const record = await setCandidateEnvironmentState({
        id: parsed.values.id,
        state: verb === "promote" ? "promoted" : "dropped",
      }).catch(refused)
      console.log("factory: candidate " + record.id + " " + record.state)
      return
    }
    return fail("candidate needs one of new, register, list, promote, drop")
  }

  if (command === "event" && argv[1] === "amend") {
    const parsed = parseArgs({
      args: argv.slice(2),
      options: {
        id: { type: "string" },
        event: { type: "string" },
        text: { type: "string" },
        file: { type: "string" },
        by: { type: "string", default: process.env.USER ?? "chief" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined || parsed.values.event === undefined)
      return fail("event amend needs --id and --event")
    let text =
      parsed.values.text ??
      (parsed.values.file === undefined ? "" : await readFile(parsed.values.file, "utf8"))
    if (text.trim() === "-") text = await readStdin()
    if (text.trim() === "")
      return fail("event amend needs the new text in --text, --text - or --file")
    const log = await readEvents({ id: parsed.values.id })
    const wanted = parsed.values.event
    const exact = log.find((event) => event.id === wanted)
    const prefixed = exact === undefined ? log.filter((event) => event.id.startsWith(wanted)) : []
    if (exact === undefined && prefixed.length > 1)
      return fail(
        "AmbiguousEvent: " + wanted + " matches " + prefixed.map((event) => event.id).join(", "),
      )
    const target = exact ?? prefixed[0]
    if (target === undefined) return fail("EventNotFound: " + wanted)
    await amendEvent({
      id: parsed.values.id,
      eventId: target.id,
      text,
      by: parsed.values.by,
    })
    console.log(
      "factory: amended " +
        target.id +
        " (" +
        String(text.length) +
        " chars) — id and position kept",
    )
    return
  }
  if (command === "event" && (argv[1] === "retire" || argv[1] === "resolve")) {
    const parsed = parseArgs({
      args: argv.slice(2),
      options: {
        id: { type: "string" },
        event: { type: "string" },
        reason: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined || parsed.values.event === undefined)
      return fail("event " + argv[1] + " needs --id and --event")
    // Read before writing: a retire that names nothing must refuse rather than print success. A
    // long chat slug is easy to truncate, and "retired" over an event that never matched is the
    // worst of both — the chief believes the queue moved and the poll re-offers it.
    const log = await readEvents({ id: parsed.values.id })
    const wanted = parsed.values.event
    // A chat slug is long and a terminal truncates it. An exact id wins; otherwise a UNIQUE prefix
    // resolves — and an ambiguous one lists its candidates instead of guessing, because retiring the
    // wrong event is silent and a truncated id that matches nothing used to read like 'already done'.
    const exact = log.find((event) => event.id === wanted)
    const prefixed = exact === undefined ? log.filter((event) => event.id.startsWith(wanted)) : []
    if (exact === undefined && prefixed.length > 1)
      return fail(
        "AmbiguousEvent: " + wanted + " matches " + prefixed.map((event) => event.id).join(", "),
      )
    const before = exact ?? prefixed[0]
    if (before === undefined) return fail("EventNotFound: " + wanted)
    if (before.status === "consumed")
      return fail("EventAlreadyConsumed: " + parsed.values.event + " at " + before.at)
    await consumeEvents({
      id: parsed.values.id,
      ids: [before.id],
      // A retire by hand is an instruction; `resolve` is the answer to a question and may be
      // re-armed by the next update. Both stamp the time the human decided.
      retire: {
        at: new Date().toISOString(),
        ...(parsed.values.reason === undefined ? {} : { reason: parsed.values.reason }),
      },
    })
    // Retiring a Linear event without moving the cursor is how it comes back: the next poll reads
    // the cursor, the issue is still open, and the same id is offered again. Advance that kind's
    // cursor to the event's own time, so a re-poll cannot re-emit what a human already dismissed.
    const record = await readWorkstream({ id: parsed.values.id })
    const retired =
      record === undefined
        ? undefined
        : (await readEvents({ id: parsed.values.id })).find(
            (event) => event.id === parsed.values.event,
          )
    const advanced =
      record !== undefined &&
      retired !== undefined &&
      retired.id.startsWith("linear:") &&
      Date.parse(retired.at) > Date.parse(record.cursors.linear || "1970-01-01T00:00:00.000Z")
    if (advanced && record !== undefined && retired !== undefined) {
      await writeOperator({
        record: { ...record, cursors: { ...record.cursors, linear: retired.at } },
        // An operator write: without it a pass merge copies `current` back over the cursor and the
        // retired issue returns on the next poll — the same revert as the guards and the ignore.
        control: true,
      })
    }
    console.log(
      "factory: event " +
        parsed.values.event +
        " " +
        (argv[1] === "resolve" ? "resolved" : "retired") +
        " for " +
        parsed.values.id +
        (advanced && retired !== undefined ? " (linear cursor at " + retired.at + ")" : "") +
        (parsed.values.reason === undefined ? "" : " — " + parsed.values.reason),
    )
    return
  }

  if (command === "event") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        kind: { type: "string" },
        payload: { type: "string" },
        at: { type: "string" },
        source: { type: "string" },
        ref: { type: "string" },
        title: { type: "string" },
        evidence: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined || parsed.values.kind === undefined)
      return fail("event needs --id and --kind")
    const source = parsed.values.source
    if (source !== undefined && !isSource(source))
      return fail("--source must be linear, chat or signal")
    if (source !== undefined && parsed.values.ref === undefined)
      return fail("--source needs --ref, so the same item queues once")
    const at = parsed.values.at ?? new Date().toISOString()
    const id = parsed.values.kind + "-" + Date.parse(at)
    // A source names the item and its title is the contract the pass reads. An empty payload is
    // an event with no work in it: the runner consumes it, the pass has nothing to do, and the
    // work disappears into a "done". `--payload` still wins when a caller has a richer shape.
    const payload = (() => {
      if (parsed.values.payload !== undefined) {
        // oxlint-disable-next-line plumb-effect/no-try-catch -- a bad payload is a refusal
        try {
          return JSON.parse(parsed.values.payload) as unknown
        } catch {
          return fail("--payload is not JSON")
        }
      }
      if (parsed.values.title === undefined) return {}
      return {
        task: parsed.values.title,
        ...(parsed.values.evidence === undefined ? {} : { evidence: parsed.values.evidence }),
      }
    })()
    const provenance: Provenance | undefined =
      source === undefined
        ? undefined
        : provenanceOf({
            source,
            ref: parsed.values.ref ?? id,
            title: parsed.values.title ?? parsed.values.kind,
            evidence: parsed.values.evidence ?? "",
          })
    const queued = await appendEvent({
      id: parsed.values.id,
      event: {
        id,
        kind: parsed.values.kind,
        at,
        payload,
        status: "pending",
        ...(provenance === undefined ? {} : { provenance }),
      },
    })
    console.log(
      "factory: event " +
        id +
        (queued ? " queued for " : " already queued for ") +
        parsed.values.id +
        (provenance === undefined ? "" : " (" + provenance.source + " " + provenance.ref + ")"),
    )
    return
  }

  if (command === "queue" || command === "intent") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        text: { type: "string" },
        file: { type: "string" },
        source: { type: "string", default: "chat" },
        split: { type: "boolean", default: false },
        at: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("queue needs --id")
    if (!isSource(parsed.values.source)) return fail("--source must be linear, chat or signal")
    let text =
      parsed.values.text ??
      (parsed.values.file === undefined ? "" : await readFile(parsed.values.file, "utf8"))
    // A brief is one event. Splitting was the default once, and it turned a bulleted brief into
    // eight queued passes from one ticket (AUT-555: eight events, some hours of queue) while a
    // prose line with no work in it became a pass of its own. `--split` is the explicit way back
    // to one event per bullet, for the case where the list really is several jobs.
    const whole = parsed.values.split !== true
    // A gate brief in build cannot run: the phase forbids tests, lint, jig and joggle, so the pass
    // no-works and the slot is lost. Name the phase at queue time — a human can act on that.
    if (whole && briefNeedsGates(text)) {
      const target = await readWorkstream({ id: parsed.values.id })
      if (target?.phase === "build")
        console.log(
          "factory: warning: BriefWrongPhase — this brief runs gates, and " +
            target.id +
            " is in build, where the pass may not run them. Move it to compress, or make it a ready/check-failed brief, or the pass will record no work.",
        )
    }
    if (text.trim() === "-") {
      // Inline code in a brief is ordinary prose, and `--text "…`cp`x`…"` runs the shell before the
      // factory sees it. `-` reads stdin, so a caller can pipe or heredoc-quote and no substitution
      // can happen anywhere in the path.
      text = await readStdin()
    }
    if (text.trim() === "") return fail("queue needs a brief in --text or --file")
    // Two tickets in one brief is two passes' worth of work in one pass's budget: the pass re-derives
    // both, commits neither, and the wall clock is spent. Refuse it where the brief enters, and name
    // the ids so the author can split without reading the event log.
    if (whole) {
      const refused = secondTickets(text)
      if (refused.length > 0)
        return fail(
          "A brief names one ticket. This one names " +
            namedTickets(text).join(", ") +
            "; split it before queueing.",
        )
    }
    const items = whole ? [text] : parseBullets(text)
    if (items.length === 0) return fail("queue needs a bullet list when --split is given")
    // A brief asking for tickets or PR prose spends a slot to learn what the roles say. Warn,
    // never block: the chief may mean it.
    if (whole && briefNotCodeShaped(text))
      console.log(
        "factory: warning: BriefNotCodeShaped — this brief asks for tickets, comments or PR prose, which a pass cannot produce (it edits files and commits). Queue it if you mean it.",
      )
    const at = parsed.values.at ?? new Date().toISOString()
    const { queued, known } = await queueTasks({
      id: parsed.values.id,
      at,
      items,
      whole,
      source: parsed.values.source,
    })
    // A queue command that cannot confirm its own write is a promise, not an action: the log is
    // rewritten by the poller and by shipping passes, and an unverified append can vanish.
    if (queued.length > 0) {
      const present = new Set((await readEvents({ id: parsed.values.id })).map((event) => event.id))
      const missing = queued.filter((id) => !present.has(id))
      if (missing.length > 0) return fail("QueueNotPersisted: " + missing.join(", "))
    }
    console.log(
      "factory: queued " +
        queued.length +
        " of " +
        items.length +
        " item(s) for " +
        parsed.values.id +
        (known.length === 0 ? "" : ", " + known.length + " already queued"),
    )
    for (const id of queued) console.log("  " + id)
    return
  }

  if (command === "adopt-commits") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        from: { type: "string" },
        commits: { type: "string" },
        policy: { type: "string", default: "keep-parent" },
        "expected-head": { type: "string" },
      },
      allowPositionals: false,
    })
    const id = parsed.values.id
    const source = parsed.values.from
    const commits = parsed.values.commits
      ?.split(",")
      .map((commit) => commit.trim())
      .filter(Boolean)
    const policy = parsed.values.policy
    const expectedHead = parsed.values["expected-head"]
    if (id === undefined || source === undefined || commits === undefined || commits.length === 0)
      return fail("adopt-commits needs --id, --from and --commits")
    if (expectedHead === undefined) return fail("adopt-commits needs --expected-head")
    if (policy !== "keep-parent" && policy !== "prefer-source")
      return fail("--policy must be keep-parent or prefer-source")
    const at = new Date().toISOString()
    const eventId = "adopt-commits-" + Date.parse(at)
    await appendEvent({
      id,
      event: {
        id: eventId,
        kind: "adopt-commits",
        at,
        payload: { source, commits, policy, expectedHead },
        status: "pending",
      },
    })
    console.log("factory: adopt-commits " + eventId + " queued for " + id)
    return
  }

  if (command === "run") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        worker: { type: "string" },
        event: { type: "string" },
        at: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("run needs --id")
    const at = parsed.values.at ?? new Date().toISOString()
    // One manual pass works one event. Selecting no eventIds lets runPass consume the whole
    // pending queue, which is how eight Linear tickets disappeared into one durable answer.
    const log = await readEvents({ id: parsed.values.id })
    // An ignore is a statement about what is work, so it holds here too — an explicit
    // `--event <id>` is the way to run one anyway.
    const record = await readWorkstream({ id: parsed.values.id })
    const pending = log.filter(
      (event) =>
        event.status === "pending" && (record === undefined || !ignoredBy(record, event.id)),
    )
    const chosen =
      parsed.values.event === undefined
        ? pending
        : pending.filter((event) => event.id === parsed.values.event)
    const [next] = chosen
    // Nothing runnable but something suppressed: say so, rather than letting an empty selection
    // fall through to `runPass` with no eventIds (which consumes the whole pending queue).
    if (next === undefined && parsed.values.event === undefined) {
      const suppressed = log.filter(
        (event) =>
          event.status === "pending" && record !== undefined && ignoredBy(record, event.id),
      )
      if (suppressed.length > 0)
        return fail(
          "Ignored: " +
            suppressed.length +
            " pending " +
            (suppressed.length === 1 ? "event matches" : "events match") +
            " the workstream ignore (" +
            (record?.ignore?.kind ?? "") +
            "); pass --event <id> to run one, or clear the ignore",
        )
    }
    // The daemon scans every minute, so queueing an event and starting it by hand is a race the
    // human loses silently. A claim makes the window explicit: the pass takes the event by name,
    // and a stolen one says so instead of reading like a mistake.
    if (parsed.values.event !== undefined && next === undefined) {
      const prior = log.find((event) => event.id === parsed.values.event)
      const suppressed = prior !== undefined && record !== undefined && ignoredBy(record, prior.id)
      if (suppressed)
        return fail(
          "Ignored: " +
            prior.id +
            " matches the workstream ignore (" +
            (record?.ignore?.kind ?? "") +
            "); pass --event " +
            prior.id +
            " or clear the ignore",
        )
      return fail(
        "NoPendingEvents: " +
          parsed.values.event +
          " is " +
          (prior === undefined ? "not in this workstream's log" : prior.status) +
          " — a poll or another runner took it; `factory status` lists what is pending",
      )
    }
    if (next !== undefined) {
      const claimed = await claimEvent({
        id: parsed.values.id,
        eventId: next.id,
        by: "manual",
        at,
      })
      if (claimed === "live-claim")
        return fail("Claimed: " + next.id + " is claimed by another runner")
    }
    const result = await runPass({
      id: parsed.values.id,
      worker: parsed.values.worker,
      at,
      ...(next === undefined ? {} : { eventIds: [next.id] }),
    })
    if (!result.ok) return fail(result.reason)
    console.log(
      "factory: " +
        result.receipt.workstream +
        " pass " +
        result.receipt.pass +
        " done; checkpoint " +
        result.checkpoint.slice(0, 8),
    )
    return
  }

  if (command === "desk") {
    const sub = argv[1]
    if (sub === "list") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { json: { type: "boolean", default: false } },
        allowPositionals: false,
      })
      const items = await listDesk()
      // A listed item is open by definition; it *holds* its workstream only when the phase says
      // the workstream stopped for it. The mark is derived here, never stored on the item, and
      // a workstream with no record makes no hold claim.
      const phases = new Map((await listWorkstreams()).map((record) => [record.id, record.phase]))
      const marked = items.map((item) => ({
        ...item,
        held: heldBy({ phase: phases.get(item.workstream), item }) !== null,
      }))
      if (parsed.values.json) console.log(JSON.stringify(marked, null, 2))
      else
        for (const item of marked)
          console.log(
            item.id + "  " + item.workstream + "  " + item.title + (item.held ? "  held" : ""),
          )
      return
    }
    if (sub === "answer") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          item: { type: "string" },
          choice: { type: "string" },
          by: { type: "string", default: process.env.USER ?? "human" },
        },
        allowPositionals: false,
      })
      if (parsed.values.item === undefined || parsed.values.choice === undefined)
        return fail("desk answer needs --item and --choice")
      const at = new Date().toISOString()
      await answerDesk({
        answer: {
          item: parsed.values.item,
          choice: parsed.values.choice,
          by: parsed.values.by,
          at,
        },
      })
      // The answer is a transition in time. Without moving updatedAt, deskEvents reissues the
      // same answered card on the next poll and the workstream loops on a decision already made.
      const item = await readDesk({ id: parsed.values.item })
      if (item !== undefined) {
        const record = await readWorkstream({ id: item.workstream })
        if (record !== undefined) {
          // The card held one event, not the stream: answering it releases that event and leaves
          // every other pending event runnable. Anything else in `ignore` was set for another reason.
          const held =
            record.ignore !== undefined && record.ignore.reason.startsWith("card " + item.id)
              ? undefined
              : record.ignore
          await writeOperator({
            record: { ...record, ...(held === undefined ? {} : { ignore: held }), updatedAt: at },
            control: true,
          })
        }
      }
      console.log("factory: answered " + parsed.values.item + " = " + parsed.values.choice)
      return
    }
    if (sub === "withdraw") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          item: { type: "string" },
          by: { type: "string", default: process.env.USER ?? "factory" },
          reason: { type: "string" },
        },
        allowPositionals: false,
      })
      if (parsed.values.item === undefined || parsed.values.reason === undefined)
        return fail("desk withdraw needs --item and --reason")
      await withdrawDesk({
        withdrawal: {
          item: parsed.values.item,
          by: parsed.values.by,
          reason: parsed.values.reason,
          at: new Date().toISOString(),
        },
      })
      console.log("factory: withdrew " + parsed.values.item)
      return
    }
    if (sub === "raise") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          workstream: { type: "string" },
          title: { type: "string" },
          body: { type: "string", default: "" },
          choices: { type: "string", default: "accept,decline" },
          route: { type: "string", default: "live" },
          id: { type: "string" },
        },
        allowPositionals: false,
      })
      if (parsed.values.workstream === undefined || parsed.values.title === undefined)
        return fail("desk raise needs --workstream and --title")
      if (
        parsed.values.route !== "live" &&
        parsed.values.route !== "github" &&
        parsed.values.route !== "slack"
      )
        return fail("--route must be live, github or slack")
      const item: DeskItem = {
        id: parsed.values.id ?? "desk-" + parsed.values.workstream + "-" + Date.now(),
        workstream: parsed.values.workstream,
        kind: "decision",
        title: parsed.values.title,
        body: parsed.values.body,
        choices: parsed.values.choices
          .split(",")
          .map((choice) => choice.trim())
          .filter(Boolean),
        route: parsed.values.route,
        at: new Date().toISOString(),
      }
      await raiseDesk({ item })
      console.log("factory: desk " + item.id + " raised")
      return
    }
    return fail("desk needs list, answer or raise")
  }

  if (command === "steer") {
    const sub = argv[1]
    if (sub === "list") {
      const names = (await readdir(steerDir()).catch(() => [] as Array<string>)).filter((name) =>
        name.endsWith(".md"),
      )
      if (names.length === 0) console.log("factory: no steering notes")
      for (const name of names.sort((left, right) => left.localeCompare(right)))
        console.log(name.slice(0, -3))
      return
    }
    if (sub === "clear") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { id: { type: "string" }, before: { type: "string" } },
        allowPositionals: false,
      })
      const id = parsed.values.id
      if (id === undefined) return fail("steer clear needs --id")
      const text = await readSteer({ id })
      if (text === undefined) {
        console.log("factory: no steering for " + id)
        return
      }
      const notes = steerNotes(text)
      // Keep what the human did not ask to drop; `--before` is the surgical form, no flag clears all.
      const keep =
        parsed.values.before === undefined
          ? []
          : notes.filter((note) => Date.parse(note.at) >= Date.parse(parsed.values.before ?? ""))
      const header = "# Steering — " + id + "\n"
      const body = keep
        .map((note) => "\n## " + note.at + " — " + note.by + "\n\n" + note.text.trim() + "\n")
        .join("")
      await writeFile(steerFile({ id }), header + body)
      // The scoped copies are derived; a cleared note must not survive in one of them.
      const scopes = await readdir(steerDir()).catch(() => [] as Array<string>)
      for (const name of scopes)
        if (name.startsWith(id + "-p")) await rm(join(steerDir(), name), { force: true })
      console.log(
        "factory: " +
          id +
          " steering cleared (" +
          String(notes.length - keep.length) +
          " note(s) removed, " +
          String(keep.length) +
          " kept)",
      )
      return
    }
    if (sub === "show") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { id: { type: "string" } },
        allowPositionals: false,
      })
      const id = parsed.values.id
      if (id === undefined) return fail("steer show needs --id")
      const text = await readSteer({ id })
      console.log(text === undefined ? "factory: no steering for " + id : text.trimEnd())
      return
    }
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        text: { type: "string" },
        by: { type: "string", default: process.env.USER ?? "human" },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    const id = parsed.values.id
    const text = parsed.values.text
    if (id === undefined || text === undefined)
      return fail("steer needs --id and --text (or `steer show|list`)")
    const record = await readWorkstream({ id })
    const note = { at: new Date().toISOString(), by: parsed.values.by, text }
    // The canonical note is under FACTORY_HOME; a bound workstream also gets the room's
    // projection so the guest worker reads the same words while it runs.
    await appendSteer({ id, note, room: record?.room })
    if (parsed.values.json) console.log(JSON.stringify({ id, ...note }, null, 2))
    else console.log("factory: steered " + id + " at " + note.at)
    return
  }

  if (command === "guard") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { path: { type: "string" } },
      allowPositionals: false,
    })
    const path = parsed.values.path ?? process.cwd()
    const verdict = await branchGuard({ path })
    if (verdict._tag === "Mismatch") return fail(verdict.reason)
    console.log(
      "factory: guard " +
        (verdict._tag === "Ungoverned"
          ? "no record owns " + path
          : verdict.record.id + " is on its branch " + verdict.branch),
    )
    return
  }

  if (command === "room") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        room: { type: "string" },
        "room-root": { type: "string" },
      },
      allowPositionals: false,
    })
    const { id, room, "room-root": root } = parsed.values
    if (id === undefined || room === undefined || root === undefined)
      return fail("room needs --id, --room and --room-root")
    const record = await readWorkstream({ id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: { ...record, room: { id: room, root }, updatedAt: new Date().toISOString() },
      control: true,
    })
    console.log("factory: " + record.id + " room " + room + " (" + root + ")")
    return
  }

  if (command === "bench") {
    await benchCommand(argv.slice(1))
    return
  }

  if (command === "worker") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, worker: { type: "string" } },
      allowPositionals: false,
    })
    const { id, worker } = parsed.values
    if (id === undefined || worker === undefined) return fail("worker needs --id and --worker")
    const record = await readWorkstream({ id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: { ...record, worker, updatedAt: new Date().toISOString() },
    })
    console.log("factory: " + record.id + " worker set")
    return
  }

  if (command === "link") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, "linear-url": { type: "string" } },
      allowPositionals: false,
    })
    const { id } = parsed.values
    const url = parsed.values["linear-url"]
    if (id === undefined || url === undefined) return fail("link needs --id and --linear-url")
    if (!url.startsWith("https://linear.app/"))
      return fail("--linear-url must start with https://linear.app/")
    const record = await readWorkstream({ id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: { ...record, linearUrl: url, updatedAt: new Date().toISOString() },
    })
    console.log("factory: " + record.id + " linear link set")
    return
  }

  if (command === "cursor") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        github: { type: "string" },
        linear: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("cursor needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: {
        ...record,
        cursors: {
          github: parsed.values.github ?? record.cursors.github,
          linear: parsed.values.linear ?? record.cursors.linear,
        },
        updatedAt: new Date().toISOString(),
      },
    })
    console.log("factory: " + record.id + " cursors set")
    return
  }

  if (command === "merge-after") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, after: { type: "string", multiple: true } },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("merge-after needs --id and --after")
    const numbers = (parsed.values.after ?? []).map((value) => Number(value))
    if (numbers.some((number) => !Number.isInteger(number) || number <= 0))
      return fail("--after takes PR numbers")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: {
        ...record,
        mergeAfter: numbers,
        updatedAt: new Date().toISOString(),
      },
      control: true,
    })
    console.log(
      "factory: " +
        record.id +
        (numbers.length === 0
          ? " merges any time"
          : " merges after " + numbers.map((n) => "#" + String(n)).join(", ")),
    )
    return
  }
  if (command === "fixture") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        start: { type: "string" },
        probe: { type: "string" },
        clear: { type: "boolean" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("fixture needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (parsed.values.clear === true) {
      await writeOperator({
        record: { ...record, fixture: undefined, updatedAt: new Date().toISOString() },
        control: true,
      })
      console.log("factory: " + record.id + " fixture cleared")
      return
    }
    const port = Number(parsed.values.port)
    if (!Number.isInteger(port) || port <= 0) return fail("fixture needs --port <number>")
    await writeOperator({
      record: {
        ...record,
        fixture: {
          port,
          ...(parsed.values.host === undefined ? {} : { host: parsed.values.host }),
          ...(parsed.values.start === undefined ? {} : { start: parsed.values.start }),
          ...(parsed.values.probe === undefined ? {} : { probe: parsed.values.probe }),
        },
        updatedAt: new Date().toISOString(),
      },
      control: true,
    })
    console.log("factory: " + record.id + " fixture at 127.0.0.1:" + String(port))
    return
  }
  if (command === "priority") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, priority: { type: "string" } },
      allowPositionals: false,
    })
    const { id } = parsed.values
    const priority = parsed.values.priority
    if (id === undefined || priority === undefined)
      return fail("priority needs --id and --priority")
    // The rank knows three classes; the lever must accept every one it ranks.
    if (priority !== "normal" && priority !== "high" && priority !== "critical")
      return fail("--priority must be normal, high or critical")
    const record = await readWorkstream({ id })
    if (record === undefined) return fail("WorkstreamNotFound")
    await writeOperator({
      record: { ...record, schedulingPriority: priority, updatedAt: new Date().toISOString() },
      control: true,
    })
    console.log("factory: " + record.id + " scheduling priority set to " + priority)
    return
  }

  if (command === "daemon") {
    const sub = argv[1]
    if (sub === "stop") {
      if (argv.includes("--drain")) {
        // Drain AND stop: a command that returns success without stopping made `stop --drain ||
        // stop` a no-op, and the marker it left could silence dispatch for as long as the caller
        // took to notice. Now the wait is the command's.
        await writeFile(join(factoryHome(), "drain"), new Date().toISOString())
        console.log("factory: daemon draining (no new passes; live passes finish)")
        for (let waited = 0; waited < 240; waited += 1) {
          const active = await servedStatus()
          const live = active.rows.filter((row) => row.truth.running !== null).length
          if (live === 0) break
          await new Promise((resolve) => setTimeout(resolve, 15_000))
        }
        console.log("factory: daemon " + (await stopDaemon()))
        await rm(join(factoryHome(), "drain"), { force: true })
        return
      }
      console.log("factory: daemon " + (await stopDaemon()))
      return
    }
    if (sub !== "start" && sub !== "run") return fail("daemon needs start, run or stop")
    // A fresh daemon takes new work; the marker existed only to reach the lull.
    await rm(join(factoryHome(), "drain"), { force: true })
    const parsed = parseArgs({
      args: argv.slice(2),
      options: {
        worker: { type: "string" },
        interval: { type: "string", default: "60000" },
      },
      allowPositionals: false,
    })
    if (parsed.values.worker === undefined) return fail("daemon needs --worker")
    const interval = Number(parsed.values.interval)
    if (!Number.isInteger(interval) || interval < 1)
      return fail("--interval must be a positive integer")
    if (sub === "start") {
      const pid = await startDaemon({ worker: parsed.values.worker, intervalMs: interval })
      console.log("factory: daemon " + pid + " running")
      return
    }
    await runDaemon({ worker: parsed.values.worker, intervalMs: interval })
    return
  }

  if (command === "retire") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, "close-pr": { type: "boolean", default: false } },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("retire needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (parsed.values["close-pr"]) {
      if (record.pr === undefined) return fail("--close-pr needs a PR workstream")
      const closed = spawnSync(
        process.env.GH_BIN ?? "gh",
        ["pr", "close", String(record.pr), "--repo", record.repo],
        { encoding: "utf8" },
      )
      if (closed.status !== 0)
        return fail("gh pr close failed: " + (closed.stderr || closed.stdout).trim())
    }
    await writeOperator({
      record: { ...record, phase: "done", updatedAt: new Date().toISOString() },
    })
    console.log(
      "factory: " +
        record.id +
        " retired" +
        (record.pr === undefined ? "" : " (PR #" + record.pr + ")"),
    )
    return
  }

  if (command === "ignore") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        kind: { type: "string", multiple: true },
        reason: { type: "string" },
        by: { type: "string" },
        off: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("ignore needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (parsed.values.off) {
      const { ignore: _cleared, ...rest } = record
      await writeOperator({ record: rest })
      console.log("factory: " + record.id + " ignore cleared")
      return
    }
    const kinds = parsed.values.kind ?? []
    if (kinds.length === 0)
      return fail(
        "ignore needs --kind: a pattern (linear:issue:*) or an exact event id, repeated for a set",
      )
    if (parsed.values.reason === undefined)
      return fail("ignore needs --reason, so the next reader knows why")
    const ignore = {
      // One pattern keeps the old shape; several become a list, which is how a hold is scoped to
      // an event set instead of parking the whole workstream.
      ...(kinds.length === 1 ? { kind: kinds[0] } : { kinds }),
      reason: parsed.values.reason,
      // A holder with no name is not a holder. The session env is not visible to a shell, so the
      // last resort is the person and the machine, which is at least a name to ask.
      by:
        parsed.values.by ??
        process.env["EXECUTOR_WORKSTREAM"] ??
        process.env["PI_SESSION_ID"] ??
        (process.env["USER"] ?? "user") + "@" + hostname(),
      at: new Date().toISOString(),
    }
    await writeOperator({ record: { ...record, ignore } })
    console.log(
      "factory: " + record.id + " suppresses " + kinds.join(", ") + " (" + ignore.reason + ")",
    )
    return
  }

  if (command === "dirty") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, observe: { type: "boolean", default: false } },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("dirty needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (parsed.values.observe) {
      const { strictDirty: _cleared, ...rest } = record
      await writeOperator({ record: rest })
      console.log("factory: " + record.id + " dirty-tree guard observes")
      return
    }
    await writeOperator({ record: { ...record, strictDirty: true } })
    console.log("factory: " + record.id + " dirty-tree guard refuses unexplained paths")
    return
  }

  if (command === "conventions") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, path: { type: "string", default: "AGENTS.md" } },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("conventions needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    const path = parsed.values.path
    const text = await readFile(join(record.path, path), "utf8").catch(() => undefined)
    if (text === undefined) return fail("conventions file not found: " + path)
    const at = new Date().toISOString()
    const sha = createHash("sha256").update(text).digest("hex")
    await writeOperator({
      record: { ...record, conventions: { path, sha, at }, updatedAt: at },
      control: true,
    })
    console.log("factory: " + record.id + " conventions " + path + " @ " + sha.slice(0, 12))
    return
  }

  if (command === "attention") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string", multiple: true },
        session: { type: "string" },
        once: { type: "boolean", default: false },
        heartbeat: { type: "boolean", default: false },
        "heartbeat-for": { type: "string", multiple: true },
        interval: { type: "string" },
        "max-interval": { type: "string" },
      },
      allowPositionals: false,
    })
    const ids = parsed.values.id ?? []
    if (ids.length === 0) return fail("attention needs --id (repeat it to watch several)")
    const session =
      parsed.values.session ??
      (ids.length === 1 ? (await readWorkstream({ id: ids[0]! }))?.notify?.session : undefined)
    if (session === undefined)
      return fail("attention needs --session when it watches more than one workstream")
    const number = (
      value: string | undefined,
      fallback: number,
      label: string,
    ): number | string => {
      if (value === undefined) return fallback
      const parsedValue = Number(value)
      return Number.isFinite(parsedValue) && parsedValue > 0
        ? parsedValue
        : label + " must be a positive number"
    }
    const initial = number(parsed.values.interval, 60_000, "--interval")
    if (typeof initial === "string") return fail(initial)
    const maximum = number(parsed.values["max-interval"], 1_800_000, "--max-interval")
    if (typeof maximum === "string") return fail(maximum)
    if (initial > maximum) return fail("--interval must not exceed --max-interval")
    const heartbeat = parsed.values.heartbeat === true
    // A stream can ask for a beat only while it is busy: the critical path wants a fixed cadence
    // during a pass and adaptive silence once it is idle.
    const beatFor = new Set(parsed.values["heartbeat-for"] ?? [])
    // What origin holds now, read per tick. A failed read is 'unknown', never a stale sha: the
    // record's head is the last ship's observation and five commits can land after it.
    // A read that fails once is not evidence the branch is gone, and a bare `unknown` twice in a row
    // makes the heartbeat worth less than the status call it replaced. Retry once, then carry the
    // error class: `unknown` alone cannot tell a timeout from an auth prompt or a missing remote.
    const remoteRead = (record: Workstream): { sha: string } | { failure: string } => {
      let last: { failure: string } = { failure: "unknown" }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = spawnSync("git", ["-C", record.path, "ls-remote", "origin", record.branch], {
          encoding: "utf8",
          timeout: 8000,
        })
        if (result.status === 0) {
          const sha = ((result.stdout ?? "").trim().split("\n")[0] ?? "").split(/\s+/u)[0] ?? ""
          if (/^[0-9a-f]{7,40}$/u.test(sha)) return { sha }
          last = { failure: "no-ref" }
          continue
        }
        const error = (result.error as { code?: string } | undefined)?.code
        const stderr = (result.stderr ?? "").toLowerCase()
        last =
          error === "ETIMEDOUT" || result.signal === "SIGTERM"
            ? { failure: "timeout" }
            : stderr.includes("permission denied") || stderr.includes("could not read username")
              ? { failure: "auth" }
              : { failure: "exit " + String(result.status) }
      }
      return last
    }
    const remoteHead = (record: Workstream): string => {
      const read = remoteRead(record)
      return "sha" in read ? read.sha : "unknown (" + read.failure + ")"
    }
    // Known reds: what the last readiness record failed, plus check-failed events still pending.
    const redsOf = (row: {
      readonly record: Workstream
      readonly truth: WorkstreamTruth
    }): number =>
      (row.record.readiness?.checks?.filter((check) => check.exit !== 0).length ?? 0) +
      row.truth.pending.filter((event) => event.kind === "check-failed").length
    // The fleet fraction is the daemon's, from its lock: the limit lives in the daemon's
    // environment, so a reader that consults its own env reports a different shop.
    const shopLock = await readFile(join(factoryHome(), "shop.lock"), "utf8")
      .then((text) => JSON.parse(text) as { readonly limit?: number })
      .catch(() => ({}) as { readonly limit?: number })

    // A stream with feature work that is not running is either cooling down or starved; the
    // reader should not have to ask which. Ten minutes is the cooldown plus one poll.
    const starvedOf = (row: {
      readonly record: Workstream
      readonly truth: WorkstreamTruth
    }): string | null => {
      const features = row.truth.pending.filter((event) =>
        ["task", "issue", "review", "comment", "parent", "merge-conflict"].includes(event.kind),
      ).length
      if (features === 0 || row.truth.running !== null) return null
      if (row.record.phase === "done" || row.record.phase === "blocked") return null
      const last =
        row.truth.lastReceipt?.at === undefined ? 0 : Date.parse(row.truth.lastReceipt.at)
      const age = last === 0 ? Infinity : (Date.now() - last) / 60_000
      // The fraction says whether it is waiting for a slot or simply not being picked.
      const fleet =
        (shopLock.limit ?? 0) === 0
          ? ""
          : " fleet " + String(heldNowValue) + "/" + String(shopLock.limit)
      return age >= 10 ? Math.round(age) + "m" + fleet : null
    }
    const lineOf = (row: {
      readonly record: Workstream
      readonly truth: WorkstreamTruth
    }): string =>
      [
        row.record.id,
        row.record.phase,
        "running " + (row.truth.running === null ? "none" : "#" + row.truth.running.pass),
        "pending " + row.truth.pendingEvents,
        "next " + (row.truth.nextEvent?.id ?? "none"),
        row.truth.held === null
          ? "desk " + (row.truth.openDesk?.id ?? "none")
          : "held " +
            row.truth.held.reason +
            (row.truth.held.deskId === null ? "" : " (" + row.truth.held.deskId + ")"),
        "checkpoint " + row.record.checkpoint.sha.slice(0, 8),
        "lastPassSha " + row.record.head.slice(0, 8),
        "remote " + remoteHead(row.record),
        "reds " + redsOf(row),
        ...(starvedOf(row) === null ? [] : ["STARVED " + starvedOf(row)]),
      ].join("  ")
    let lastText: string | null = null
    let heldNowValue = 0
    const tick = async (force: boolean): Promise<"sent" | "same" | "failed" | "stopped"> => {
      const served = await servedStatus()
      heldNowValue = served.rows.filter((row) => row.truth.running !== null).length
      const rows = ids.flatMap((id) => served.rows.filter((entry) => entry.record.id === id))
      if (rows.length === 0) {
        console.log("factory: attention stopped: none of " + ids.join(", ") + " exists")
        return "stopped"
      }
      const single = rows.length === 1 ? rows[0]! : undefined
      const text =
        single === undefined
          ? [
              "factory attention — " +
                rows.length +
                " workstreams · observed " +
                new Date().toISOString(),
              ...rows.map(lineOf),
            ].join("\n")
          : attentionText({
              id: single.record.id,
              phase: single.record.phase,
              runningPass: single.truth.running?.pass ?? null,
              pendingEvents: single.truth.pendingEvents,
              nextEvent: single.truth.nextEvent?.id ?? null,
              desk: single.truth.openDesk?.id ?? null,
              held: single.truth.held?.reason ?? null,
              checkpoint: single.record.checkpoint.sha ?? null,
              commit: single.record.head ?? null,
              lastPass: single.truth.lastReceipt?.pass ?? null,
              remote: remoteHead(single.record),
              reds: redsOf(single),
              observedAt: new Date().toISOString(),
            })
      const beating = rows.some((row) => beatFor.has(row.record.id) && row.truth.running !== null)
      const allDone = rows.every((row) => row.record.phase === "done")
      if (lastText === null && !force && !heartbeat && !beating) {
        lastText = text
        console.log("factory: attention baseline")
        return allDone ? "stopped" : "same"
      }
      if (!force && !heartbeat && !beating && text === lastText) {
        console.log("factory: attention unchanged")
        return allDone ? "stopped" : "same"
      }
      const answer = sendSession({ session, text })
      if (answer.sent) lastText = text
      console.log(
        "factory: attention " +
          (answer.sent ? "sent" : "not sent: " + (answer.detail ?? "unknown")),
      )
      if (allDone) return "stopped"
      return answer.sent ? "sent" : "failed"
    }

    let interval = initial
    const initialSend = await tick(parsed.values.once)
    if (parsed.values.once || initialSend === "stopped") return
    for (;;) {
      const seconds = Math.ceil(interval / 1000)
      // The wait is unconditional. A send used to skip it, so a `--heartbeat-for` stream with a
      // live pass sent six identical messages inside one second — a cadence that floods costs the
      // attention it was built to protect.
      const changed =
        ids.length === 1
          ? (await waitForAttention({ seconds, id: ids[0]! })).changed
          : await new Promise<boolean>((resolve) => {
              setTimeout(() => resolve(false), seconds * 1000)
            })
      const sent = await tick(false)
      if (sent === "stopped") return
      if (sent === "sent") interval = initial
      else if (!changed) interval = Math.min(interval * 2, maximum)
    }
  }

  if (command === "notify") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        session: { type: "string" },
        outcomes: { type: "string" },
        transport: { type: "string" },
        clear: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("notify needs --id")
    if (parsed.values.clear && parsed.values.session !== undefined)
      return fail("--clear and --session are exclusive")
    if (!parsed.values.clear && parsed.values.session === undefined)
      return fail("notify needs --session or --clear")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    const requested =
      parsed.values.outcomes === undefined
        ? undefined
        : parsed.values.outcomes
            .split(",")
            .map((outcome) => outcome.trim())
            .filter((outcome) => outcome !== "")
    const unknown = (requested ?? []).filter((outcome) => !Schema.is(NotifyOutcome)(outcome))
    if (unknown.length > 0)
      return fail("--outcomes must be done, blocked, gate or failed: " + unknown.join(", "))
    const transport = parsed.values.transport
    if (transport !== undefined && transport !== "intercom" && transport !== "board")
      return fail("--transport must be intercom or board")
    const notify: Notify | undefined = parsed.values.clear
      ? undefined
      : {
          session: parsed.values.session as string,
          ...(transport === undefined ? {} : { transport }),
          ...(requested === undefined
            ? {}
            : {
                outcomes: requested.filter((outcome): outcome is NotifyOutcome =>
                  Schema.is(NotifyOutcome)(outcome),
                ),
              }),
        }
    await writeOperator({
      record: { ...record, notify, updatedAt: new Date().toISOString() },
      control: true,
    })
    console.log(
      "factory: " +
        record.id +
        " notify " +
        (notify === undefined
          ? "cleared"
          : notify.session + " " + (notify.outcomes ?? defaultNotifyOutcomes).join(",")),
    )
    return
  }

  if (command === "gates") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: { id: { type: "string" }, file: { type: "string" } },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined || parsed.values.file === undefined)
      return fail("gates needs --id and --file")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    const text = await readFile(parsed.values.file, "utf8").catch(() => undefined)
    if (text === undefined) return fail("gates file not found: " + parsed.values.file)
    const decoded = Schema.decodeResult(Schema.fromJsonString(Gates))(text)
    if (Result.isFailure(decoded)) return fail("gates file does not decode")
    await writeOperator({
      record: { ...record, gates: decoded.success, updatedAt: new Date().toISOString() },
      control: true,
    })
    console.log("factory: " + record.id + " gates installed")
    return
  }

  if (command === "compress") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        task: { type: "string" },
        answer: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("compress needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (record.phase === "blocked" || record.phase === "reconcile") {
      if (parsed.values.answer === undefined)
        return fail(
          "compress cannot leave " + record.phase + " without --answer <desk-answer.json>",
        )
      const text = await readFile(parsed.values.answer, "utf8").catch(() => undefined)
      if (text === undefined) return fail("desk answer not found: " + parsed.values.answer)
      const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text)
      if (Result.isFailure(decoded)) return fail("desk answer is not JSON")
      const answer = Schema.decodeUnknownResult(Schema.Struct({ choice: Schema.String }))(
        decoded.success,
      )
      if (Result.isFailure(answer)) return fail("desk answer has no choice")
      if (
        answer.success.choice !== "accept" &&
        answer.success.choice !== "accept-and-continue" &&
        answer.success.choice !== "apply-evidenced"
      )
        return fail("desk answer must choose accept, accept-and-continue or apply-evidenced")
    }
    if (record.phase === "land" || record.phase === "done")
      return fail("workstream is already " + record.phase)
    // A second cut at the same head is a loop, not a compression. The first cut
    // already read this code, and the only honest answer to "what did this buy" is
    // "nothing, the tree has not moved". Refuse it here so the caller is told rather
    // than the phase quietly re-running the same read.
    const cut = await lastCompressAt(record.id)
    if (cut !== undefined && cut === record.checkpoint.sha)
      return fail(
        "CompressRepeated: the last cut ran at " +
          cut.slice(0, 8) +
          " and the head has not moved. Land the branch, or commit the work that would give a cut something to read",
      )
    const at = new Date().toISOString()
    await writeOperator({
      record: { ...record, phase: "compress", updatedAt: at },
      control: true,
    })
    await appendEvent({
      id: record.id,
      event: {
        id: "compress-" + Date.parse(at),
        kind: "task",
        at,
        payload: {
          task:
            parsed.values.task ??
            "Run one compression cut: inventory the branch changes, remove scaffolding, keep load-bearing files, and compress one duplication or domain/composition seam. One commit, push, stop. Static lenses only; no tests or CI.",
        },
        status: "pending",
      },
    })
    console.log("factory: " + record.id + " compression event queued; phase compress")
    return
  }

  if (command === "ready") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        at: { type: "string" },
        timeout: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("ready needs --id")
    const at = parsed.values.at ?? new Date().toISOString()
    if (Number.isNaN(Date.parse(at))) return fail("--at must be an ISO instant")
    const timeoutMs =
      parsed.values.timeout === undefined ? undefined : Number(parsed.values.timeout)
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1))
      return fail("--timeout must be a positive integer of milliseconds")
    const result = await runReady({ id: parsed.values.id, at, timeoutMs })
    for (const check of result.checks)
      console.log(
        check.name + "  exit " + check.exit + "  " + Math.round(check.durationMs / 1000) + "s",
      )
    if (!result.ok) {
      console.error(
        "factory: ready failed" + (result.reason === undefined ? "" : ": " + result.reason),
      )
      process.exitCode = 1
    }
    return
  }

  if (command === "phase") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        set: { type: "string" },
        answer: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined || parsed.values.set === undefined)
      return fail("phase needs --id and --set")
    if (!Schema.is(Phase)(parsed.values.set))
      return fail("--set must be one of reconcile, build, compress, land, blocked, done")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")

    // A phase change is a gate, not a convenience. Leaving reconcile or blocked needs an
    // answer record; otherwise anyone can advance a held workstream (a probe did exactly that).
    if (record.phase === "reconcile" || record.phase === "blocked") {
      if (parsed.values.answer === undefined)
        return fail(
          "desk gate: " +
            record.phase +
            " -> " +
            parsed.values.set +
            " needs --answer <desk-answer.json>",
        )
      const text = await readFile(parsed.values.answer, "utf8").catch(() => undefined)
      let choice: string
      if (text === undefined) {
        const stored = await readAnswer({ id: parsed.values.answer })
        if (stored === undefined) return fail("desk answer not found: " + parsed.values.answer)
        choice = stored.choice
      } else {
        const answer = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text)
        if (Result.isFailure(answer)) return fail("desk answer is not JSON")
        const decoded = Schema.decodeUnknownResult(Schema.Struct({ choice: Schema.String }))(
          answer.success,
        )
        if (Result.isFailure(decoded)) return fail("desk answer has no choice")
        choice = decoded.success.choice
      }
      // `resume` is the gate card's own word for "keep the protected change and continue".
      // A deferred answer must not advance the phase; `defer` is a refusal, not consent.
      const word = choice.trim().toLowerCase()
      if (word === "defer") return fail("desk answer deferred; workstream stays " + record.phase)
      if (!acceptsPhase(word))
        return fail(
          "desk answer must accept (accept, accept-and-continue, apply-evidenced, resume, go, yes or approve)",
        )
    }

    await writeOperator({
      record: { ...record, phase: parsed.values.set, updatedAt: new Date().toISOString() },
      control: true,
    })
    console.log("factory: " + record.id + " phase " + parsed.values.set)
    return
  }

  if (command === "budget") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        "passes-per-phase": { type: "string" },
        "wall-minutes": { type: "string" },
      },
      allowPositionals: false,
    })
    const { id } = parsed.values
    if (id === undefined) return fail("budget needs --id")
    if (
      parsed.values["passes-per-phase"] === undefined &&
      parsed.values["wall-minutes"] === undefined
    )
      return fail("budget needs --passes-per-phase or --wall-minutes")
    const passes =
      parsed.values["passes-per-phase"] === undefined
        ? undefined
        : Number(parsed.values["passes-per-phase"])
    if (passes !== undefined && (!Number.isInteger(passes) || passes < 1))
      return fail("--passes-per-phase must be a positive integer")
    const wall =
      parsed.values["wall-minutes"] === undefined
        ? undefined
        : Number(parsed.values["wall-minutes"])
    if (wall !== undefined && (!Number.isFinite(wall) || wall < 0))
      return fail("--wall-minutes must be zero or a positive number")
    const record = await readWorkstream({ id })
    if (record === undefined) return fail("unknown workstream " + id)
    await writeOperator({
      record: {
        ...record,
        budgets: {
          ...record.budgets,
          ...(passes === undefined ? {} : { passesPerPhase: passes }),
          ...(wall === undefined ? {} : { wallMinutesPerPass: wall }),
        },
        updatedAt: new Date().toISOString(),
      },
      control: true,
    })
    console.log(
      "factory: " +
        id +
        (passes === undefined ? "" : " passes per phase -> " + passes) +
        (wall === undefined ? "" : " wall minutes -> " + (wall === 0 ? "none" : wall)),
    )
    return
  }

  if (command === "report") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        workstream: { type: "string" },
        kind: { type: "string" },
        command: { type: "string" },
        expected: { type: "string" },
        actual: { type: "string" },
        output: { type: "string", default: "" },
        blocked: { type: "boolean", default: false },
        id: { type: "string" },
        deliver: { type: "string" },
      },
      allowPositionals: false,
    })
    const { workstream, kind, command: invoked, expected, actual } = parsed.values
    if (
      workstream === undefined ||
      kind === undefined ||
      invoked === undefined ||
      expected === undefined ||
      actual === undefined
    )
      return fail("report needs --workstream, --kind, --command, --expected and --actual")
    if (!Schema.is(ReportKind)(kind))
      return fail("--kind must be ergonomics, conformance, docs, blocker or quality")
    const at = new Date().toISOString()
    const id = parsed.values.id ?? "report-" + workstream + "-" + Date.parse(at)
    const report: Report = {
      id,
      workstream,
      kind,
      at,
      command: invoked,
      expected,
      actual,
      output: parsed.values.output,
      blocked: parsed.values.blocked,
      fingerprint: fingerprintOf({ kind, command: invoked, actual }),
    }
    await writeReport({ report })
    console.log("factory: report " + id + " written")
    if (parsed.values.deliver !== undefined) {
      const delivered = deliverReport({ report, to: parsed.values.deliver })
      if (Result.isFailure(delivered))
        return fail("report written, but intercom delivery failed: " + delivered.failure)
    }
    return
  }

  if (command === "watch") {
    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        id: { type: "string" },
        worker: { type: "string" },
        once: { type: "boolean", default: false },
        interval: { type: "string", default: "60000" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("watch needs --id")
    const interval = Number(parsed.values.interval)
    if (!Number.isInteger(interval) || interval < 1)
      return fail("--interval must be a positive integer")
    for (;;) {
      const outcome = await watchOnce({
        id: parsed.values.id,
        worker: parsed.values.worker,
        at: new Date().toISOString(),
      })
      console.log(
        "factory: watch " +
          parsed.values.id +
          " appended " +
          outcome.appended.length +
          ", passes " +
          outcome.passes.filter((pass) => pass.ok).length +
          "/" +
          outcome.passes.length,
      )
      if (parsed.values.once) return
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
  }

  if (command === "credentials") {
    const sub = argv[1]
    if (sub === "list") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { json: { type: "boolean", default: false } },
        allowPositionals: false,
      })
      const credentials = await listCredentials()
      if (parsed.values.json) console.log(JSON.stringify(credentials, null, 2))
      else if (credentials.length === 0) console.log("no credentials configured")
      else
        for (const credential of credentials)
          console.log(
            credential.id.padEnd(18) +
              credential.kind.padEnd(10) +
              credential.env.join(",") +
              (credential.description === undefined ? "" : "  " + credential.description),
          )
      return
    }
    if (sub === "set") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: {
          id: { type: "string" },
          kind: { type: "string" },
          env: { type: "string", multiple: true },
          description: { type: "string" },
        },
        allowPositionals: false,
      })
      const { id, kind } = parsed.values
      if (id === undefined || kind === undefined)
        return fail("credentials set needs --id and --kind")
      if (!Schema.is(CredentialKind)(kind))
        return fail("--kind must be github, opencode, mcp, service, observability or generic")
      const specs = parsed.values.env ?? []
      if (specs.length === 0)
        return fail("credentials set needs at least one --env NAME or --env NAME=HOST_VAR")
      const env: Record<string, string> = {}
      for (const spec of specs) {
        const [target, source] = spec.includes("=") ? spec.split("=", 2) : [spec, spec]
        if (target === undefined || target === "" || source === undefined || source === "")
          return fail("--env needs NAME or NAME=HOST_VAR")
        const value = process.env[source]
        if (value === undefined || value === "")
          return fail("host environment has no " + source + " for --env " + spec)
        env[target] = value
      }
      const summary = await setCredential({
        id,
        kind,
        description: parsed.values.description,
        env,
        at: new Date().toISOString(),
      })
      console.log(
        "credential " +
          summary.id +
          " (" +
          summary.kind +
          ") stores " +
          summary.env.join(", ") +
          "; secret values were not printed",
      )
      return
    }
    if (sub === "remove") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { id: { type: "string" } },
        allowPositionals: false,
      })
      if (parsed.values.id === undefined) return fail("credentials remove needs --id")
      const removed = await removeCredential({ id: parsed.values.id })
      if (!removed) return fail("no credential " + parsed.values.id)
      console.log("credential " + parsed.values.id + " removed")
      return
    }
    if (sub === "check") {
      const parsed = parseArgs({
        args: argv.slice(2),
        options: { path: { type: "string" }, json: { type: "boolean", default: false } },
        allowPositionals: false,
      })
      if (parsed.values.path === undefined) return fail("credentials check needs --path")
      const checks = await checkRepositoryCredentials({ repo: parsed.values.path })
      if (parsed.values.json) console.log(JSON.stringify(checks, null, 2))
      else if (checks.length === 0) console.log("no repository credential manifest")
      else
        for (const check of checks)
          console.log(
            check.id.padEnd(18) +
              check.kind.padEnd(10) +
              check.env.join(",").padEnd(24) +
              (check.present ? "ready" : "MISSING " + check.missingEnv.join(",")) +
              "  " +
              check.reason,
          )
      if (checks.some((check) => check.required && !check.present)) process.exitCode = 1
      return
    }
    return fail("credentials needs list, set, remove or check")
  }

  if (command === "grant") {
    const sub = argv[1]
    const parsed = parseArgs({
      args: argv.slice(2),
      options: {
        workstream: { type: "string" },
        credential: { type: "string", multiple: true },
        json: { type: "boolean", default: false },
      },
      allowPositionals: false,
    })
    const workstream = parsed.values.workstream
    if (workstream === undefined) return fail("grant needs --workstream")
    if (sub === "list") {
      const ids = await grantsFor({ workstream })
      if (parsed.values.json) console.log(JSON.stringify(ids, null, 2))
      else if (ids.length === 0) console.log("no credentials granted to " + workstream)
      else console.log(ids.join("\n"))
      return
    }
    if (sub === "set") {
      const ids = parsed.values.credential ?? []
      if (ids.length === 0) return fail("grant set needs --credential")
      const granted = await setGrants({ workstream, credentials: ids })
      console.log("granted " + granted.join(", ") + " to " + workstream)
      return
    }
    if (sub === "revoke") {
      const ids = parsed.values.credential ?? []
      if (ids.length === 0) return fail("grant revoke needs --credential")
      const current = await grantsFor({ workstream })
      const next = current.filter((id) => !ids.includes(id))
      await setGrants({ workstream, credentials: next })
      console.log(
        "granted to " + workstream + ": " + (next.length === 0 ? "none" : next.join(", ")),
      )
      return
    }
    return fail("grant needs set, list or revoke")
  }

  if (command === "executor") {
    const sub = argv[1]
    const parsed = parseArgs({
      args: argv.slice(2),
      options: {
        id: { type: "string" },
        ttl: { type: "string", default: "900" },
        out: { type: "string" },
      },
      allowPositionals: false,
    })
    if (parsed.values.id === undefined) return fail("executor needs --id")
    const record = await readWorkstream({ id: parsed.values.id })
    if (record === undefined) return fail("WorkstreamNotFound")
    if (sub === "prepare") {
      const prepared = await prepareWorkstreamCredentials({
        repo: record.path,
        workstream: record.id,
      })
      if (prepared.mode === null)
        console.log("no repository credential manifest; " + record.id + " keeps the host env")
      else if (!prepared.managed)
        console.log(
          "advisory " +
            record.id +
            "; " +
            prepared.checks.filter((check) => check.present).length +
            "/" +
            prepared.checks.length +
            " account(s) ready; host env unchanged until mode is enforce",
        )
      else
        console.log(
          "enforced " +
            record.id +
            "; " +
            prepared.checks.filter((check) => check.present).length +
            " credential(s) granted; host env is filtered",
        )
      return
    }
    if (sub === "lease") {
      const seconds = Number(parsed.values.ttl)
      if (!Number.isInteger(seconds) || seconds < 1) return fail("--ttl must be a positive integer")
      const lease = await leaseFor({
        workstream: record.id,
        ttlMs: seconds * 1000,
        at: Date.now(),
      })
      const path = await writeLease({ lease, out: parsed.values.out })
      console.log(path)
      return
    }
    return fail("executor needs prepare or lease")
  }

  if (command !== "adopt") return fail("unknown command " + command + " (see --help)")
  const parsed = parseArgs({
    args: argv.slice(1),
    options: {
      path: { type: "string" },
      project: { type: "string" },
      "linear-project-id": { type: "string" },
      "linear-url": { type: "string" },
      worker: { type: "string" },
      label: { type: "string" },
      delivery: { type: "string" },
      reports: { type: "string" },
      repo: { type: "string" },
      room: { type: "string" },
      "room-root": { type: "string" },
      unbound: { type: "boolean", default: false },
      notify: { type: "string" },
      "notify-outcomes": { type: "string" },
      "notify-transport": { type: "string" },
      pr: { type: "string" },
      id: { type: "string" },
      phase: { type: "string", default: "reconcile" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  })
  if (parsed.values.help === true) {
    console.log(usage)
    return
  }
  const { path, project, label, pr } = parsed.values
  const linearUrl = parsed.values["linear-url"]
  if (linearUrl !== undefined && !linearUrl.startsWith("https://linear.app/"))
    return fail("--linear-url must start with https://linear.app/")
  if (path === undefined || project === undefined || label === undefined)
    return fail("adopt needs --path, --project and --label")
  const delivery = parsed.values.delivery
  if (delivery !== undefined && delivery !== "pr" && delivery !== "trunk")
    return fail("--delivery must be pr or trunk")
  if (delivery === "pr" && pr === undefined) return fail("PR delivery needs --pr")
  if (delivery === "trunk" && pr !== undefined) return fail("trunk delivery does not take --pr")
  const number = pr === undefined ? undefined : Number(pr)
  if (number !== undefined && (!Number.isInteger(number) || number < 1))
    return fail("--pr must be a positive integer")
  const phase = parsed.values.phase
  if (!Schema.is(Phase)(phase))
    return fail("--phase must be one of reconcile, build, compress, land, blocked, done")
  const id = parsed.values.id ?? slug(number === undefined ? label : label + "-" + number)
  const roomId = parsed.values.room
  const roomRoot = parsed.values["room-root"]
  // Both or neither: an id with no root names no directory, and a root with no id names no room.
  if ((roomId === undefined) !== (roomRoot === undefined))
    return fail("--room and --room-root go together")
  const room =
    roomId === undefined || roomRoot === undefined ? undefined : { id: roomId, root: roomRoot }
  // A room is optional worktree context (ADR 0028): the pass runs on the host either way. An
  // existing `--unbound` stays accepted so older handoff scripts do not break.
  const notifySession = parsed.values.notify
  const outcomes = parsed.values["notify-outcomes"]
  const transport = parsed.values["notify-transport"]
  // An outcome or transport with no session names nobody to tell: it is a typo, not a default.
  if ((outcomes !== undefined || transport !== undefined) && notifySession === undefined)
    return fail("--notify-outcomes and --notify-transport need --notify <session>")
  if (transport !== undefined && transport !== "intercom" && transport !== "board")
    return fail("--notify-transport must be intercom or board")
  const requested =
    outcomes === undefined
      ? undefined
      : outcomes
          .split(",")
          .map((outcome) => outcome.trim())
          .filter((outcome) => outcome !== "")
  const unknown = (requested ?? []).filter((outcome) => !Schema.is(NotifyOutcome)(outcome))
  if (unknown.length > 0)
    return fail("--notify-outcomes must be done, blocked, gate or failed: " + unknown.join(", "))
  const notify: Notify | undefined =
    notifySession === undefined
      ? undefined
      : {
          session: notifySession,
          ...(transport === undefined ? {} : { transport }),
          ...(requested === undefined
            ? {}
            : {
                outcomes: requested.filter((outcome): outcome is NotifyOutcome =>
                  Schema.is(NotifyOutcome)(outcome),
                ),
              }),
        }

  const result = await adopt({
    path,
    project,
    linearProjectId: parsed.values["linear-project-id"],
    linearUrl,
    worker: parsed.values.worker,
    room,
    notify,
    label,
    delivery,
    reports: parsed.values.reports,
    repo: parsed.values.repo,
    pr: number,
    id,
    phase,
    at: new Date().toISOString(),
  })
  if (!result.ok) return fail(result.error.step + ": " + result.error.detail)
  const record = result.value
  console.log(
    [
      "factory: adopted " + record.id,
      "  project    " + record.project,
      "  path       " + record.path,
      "  room       " +
        (record.room === undefined
          ? "unbound — landing will need `factory room --id " + record.id + " …`"
          : record.room.id + " (" + record.room.root + ")"),
      "  notify     " +
        (record.notify === undefined
          ? "none"
          : record.notify.session +
            " (" +
            (record.notify.outcomes ?? defaultNotifyOutcomes).join(",") +
            ")"),
      "  branch     " + record.branch + " @ " + record.head.slice(0, 8),
      "  delivery   " +
        (record.delivery ?? "pr") +
        (record.pr === undefined
          ? " -> " + record.base
          : " PR " + record.pr + " -> " + record.base),
      "  phase      " + record.phase,
      "  checkpoint " + record.checkpoint.sha.slice(0, 8) + " (" + record.checkpoint.ref + ")",
      "  record     " + record.id + ".json",
    ].join("\n"),
  )
}

/** The factory commands, callable from board without re-parsing another process's argv. */
export const factoryMain = async (
  argv: ReadonlyArray<string> = process.argv.slice(2),
): Promise<void> => main(argv)

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) factoryMain().catch((cause) => fail(String(cause)))
