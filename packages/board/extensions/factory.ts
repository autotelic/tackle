/**
 * factory as a pi extension.
 *
 * The factory already has the truth: workstream records, receipts, the event log and the
 * desk under FACTORY_HOME. This extension is the missing delivery edge on the session side:
 * it watches those stores, reads the same `factory status --json` a human reads, and injects
 * one custom message into this pi session when a workstream whose notify target is this
 * session changes.
 *
 * It deliberately does not use intercom. The notification is a board/factory record already;
 * the extension is the client that turns a change into a turn.
 *
 * This file is not typechecked by the package: pi loads it and strips the types itself.
 */
import { existsSync, watch, type FSWatcher } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"

/** The package root: the directory above `extensions/`. */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** The CLI that owns the truth; prefer the built bin, but work from source in a checkout. */
const cliArgs = (): ReadonlyArray<string> =>
  existsSync(join(root, "dist", "factory", "cli.js"))
    ? [join(root, "bin", "factory.js")]
    : ["--conditions=development", join(root, "src", "factory", "cli.ts")]

const factoryHome = (): string =>
  process.env.FACTORY_HOME === undefined || process.env.FACTORY_HOME === ""
    ? join(homedir(), ".factory")
    : process.env.FACTORY_HOME

interface Row {
  readonly id: string
  readonly phase: string
  readonly head?: string
  readonly checkpoint?: { readonly sha?: string }
  readonly notify?: { readonly session?: string; readonly transport?: string }
  readonly running?: { readonly pass?: number } | null
  readonly pendingEvents?: number
  readonly nextEvent?: { readonly id?: string } | null
  readonly openDesk?: { readonly id?: string } | null
  readonly held?: { readonly reason?: string } | null
  readonly lastReceipt?: { readonly pass?: number; readonly status?: string } | null
}

const attention = (row: Row): string =>
  [
    "factory " + row.id + " attention",
    "phase " + row.phase,
    "running " + (row.running?.pass === undefined ? "none" : "pass #" + row.running.pass),
    "pending " + String(row.pendingEvents ?? 0),
    "next " + (row.nextEvent?.id ?? "none"),
    "desk " + (row.openDesk?.id ?? "none"),
    "held " + (row.held?.reason ?? "none"),
    "checkpoint " + (row.checkpoint?.sha === undefined ? "none" : row.checkpoint.sha.slice(0, 8)),
    "last " + (row.lastReceipt?.pass === undefined ? "none" : "pass #" + row.lastReceipt.pass),
  ].join(" · ")

const signature = (row: Row): string =>
  JSON.stringify([
    row.phase,
    row.head,
    row.checkpoint?.sha,
    row.running?.pass ?? null,
    row.pendingEvents ?? 0,
    row.nextEvent?.id ?? null,
    row.openDesk?.id ?? null,
    row.held?.reason ?? null,
    row.lastReceipt?.pass ?? null,
    row.lastReceipt?.status ?? null,
  ])

export default function (pi: ExtensionAPI): void {
  const watchers: Array<FSWatcher> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let sessionId: string | undefined
  let ctx: ExtensionContext | undefined
  const seen = new Map<string, string>()
  let seeded = false

  const read = async (): Promise<ReadonlyArray<Row>> => {
    const result = await pi.exec(process.execPath, [...cliArgs(), "status", "--json"], {
      cwd: root,
      timeout: 30_000,
    })
    if (result.code !== 0)
      throw new Error(result.stderr.trim() || "factory status exited " + result.code)
    const parsed: unknown = JSON.parse(result.stdout)
    return Array.isArray(parsed) ? (parsed as ReadonlyArray<Row>) : []
  }

  const writeHeartbeat = async (): Promise<void> => {
    if (sessionId === undefined) return
    const directory = join(factoryHome(), "extensions")
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, encodeURIComponent(sessionId) + ".json"),
      JSON.stringify({ session: sessionId, at: new Date().toISOString(), pid: process.pid }) + "\n",
    )
  }

  const scan = async (announce: boolean): Promise<void> => {
    if (ctx === undefined || sessionId === undefined) return
    const rows = await read()
    const lines: Array<string> = []
    for (const row of rows) {
      const notify = row.notify
      if (notify?.session !== sessionId) continue
      if ((notify.transport ?? "intercom") !== "board") continue
      const next = signature(row)
      if (!seeded) {
        seen.set(row.id, next)
        continue
      }
      if (seen.get(row.id) === next) continue
      seen.set(row.id, next)
      lines.push(attention(row))
    }
    if (!seeded) {
      seeded = true
      return
    }
    if (!announce || lines.length === 0) return
    pi.sendMessage(
      {
        customType: "factory",
        content: lines.join("\n"),
        display: true,
        details: { workstreams: lines.length },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    )
  }

  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void scan(true).catch((cause: unknown) => {
        ctx?.ui.notify("factory watch: " + String(cause), "error")
      })
    }, 150)
  }

  const arm = (): void => {
    const home = factoryHome()
    for (const directory of [join(home, "workstreams"), join(home, "desk")]) {
      try {
        watchers.push(watch(directory, { recursive: true }, schedule))
      } catch {
        // A missing store is a slower watch; scan still runs when the directory appears.
      }
    }
  }

  pi.on("session_start", async (_event, context) => {
    ctx = context
    sessionId = context.sessionManager.getSessionId()
    await writeHeartbeat().catch((cause: unknown) => {
      context.ui.notify("factory heartbeat: " + String(cause), "error")
    })
    heartbeat = setInterval(() => {
      void writeHeartbeat().catch(() => undefined)
    }, 20_000)
    await scan(false).catch((cause: unknown) => {
      context.ui.notify("factory watch: " + String(cause), "error")
    })
    arm()
  })

  pi.on("session_shutdown", async () => {
    if (timer !== undefined) clearTimeout(timer)
    if (heartbeat !== undefined) clearInterval(heartbeat)
    for (const watcher of watchers) watcher.close()
    watchers.length = 0
  })

  pi.registerCommand("factory-inbox", {
    description: "Read the current factory truth for this session's board notifications.",
    handler: async (_args, context) => {
      ctx = context
      sessionId = context.sessionManager.getSessionId()
      seeded = true
      const rows = await read()
      const lines = rows
        .filter((row) => row.notify?.session === sessionId)
        .filter((row) => (row.notify?.transport ?? "intercom") === "board")
        .map(attention)
      context.ui.notify(
        lines.length === 0 ? "factory: nothing to report" : lines.join("\n"),
        "info",
      )
    },
  })
}
