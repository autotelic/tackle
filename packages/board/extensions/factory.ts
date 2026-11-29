/**
 * factory as a pi extension: the durable chief.
 *
 * The factory already has the truth: workstream records, receipts, the event log and the desk
 * under FACTORY_HOME. This extension is the delivery edge on the session side, and it is
 * durable in the sense the engine uses the word:
 *
 *   - one Pi Durable Harness over `~/.factory/chief/<session-id>`, the session's own journal;
 *   - one custom attention task (`factory.chief.attention`) that sleeps with
 *     `runtime.sleepUntil`, is resumed by this host's `onWake` arm, reads `factory status` on the
 *     wake, sends one custom message when a printed line is new, commits that line with the next
 *     sleep, and stops when the session shuts down;
 *   - `factory_handoff`, a model-callable tool that plans a room, a workstream, the first ticket
 *     and the notify target from the conversation, and creates them only after a human confirms
 *     the plan it reported.
 *
 * The decisions live in `src/factory/chief.ts` and are imported below, built or from source, so
 * the plan/apply boundary and the message dedupe are tested in the package (`test/chief.test.ts`)
 * rather than by running a session. What is *not* durable is stated there too: generation still
 * runs in this Pi session, not on the Harness. See
 * `docs/adr/0016-the-chief-is-a-durable-session.md`.
 *
 * This file is not typechecked by the package: pi loads it and strips the types itself.
 */
import { existsSync, watch } from "node:fs"
import { mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

/** The package root: the directory above `extensions/`. */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** The checkout this package sits in, which is where the worker script lives. */
const checkout = resolve(root, "..", "..")

/** The CLI that owns the truth; prefer the built bin, but work from source in a checkout. */
const cliArgs = (): ReadonlyArray<string> =>
  existsSync(join(root, "dist", "factory", "cli.js"))
    ? [join(root, "bin", "factory.js")]
    : ["--conditions=development", join(root, "src", "factory", "cli.ts")]

/** The room CLI, which creates the room a handoff hands the chief. */
const roomArgs = (): ReadonlyArray<string> => {
  const room = resolve(root, "..", "room")
  return existsSync(join(room, "dist", "cli.js"))
    ? [join(room, "bin", "room.js")]
    : ["--conditions=development", join(room, "src", "cli.ts")]
}

/**
 * Pi Durable is installed with Pi, not in this workspace's node_modules.
 *
 * `scripts/factory-durable-worker.mjs` resolves it the same way for the same reason: the engine
 * belongs to the Pi runtime the session is running in, and a missing runtime is a named failure,
 * not a silent fallback to a timer.
 */
const agentModules = (): string =>
  process.env.PI_AGENT_MODULES ??
  join(homedir(), ".pi", "agent", "npm", "node_modules", "@earendil-works")

const atModule = (relative: string): string => pathToFileURL(join(agentModules(), relative)).href

const factoryHome = (): string =>
  process.env.FACTORY_HOME === undefined || process.env.FACTORY_HOME === ""
    ? join(homedir(), ".factory")
    : process.env.FACTORY_HOME

/** The chief's decisions: the build when there is one, the source in a checkout. */
const chiefModule = async (): Promise<Record<string, any>> => {
  const built = join(root, "dist", "factory", "chief.js")
  const source = join(root, "src", "factory", "chief.ts")
  return await import(pathToFileURL(existsSync(built) ? built : source).href)
}

interface ToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly details: Record<string, unknown>
  readonly isError?: boolean
}

const ok = (text: string, details: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text }],
  details,
})

const failed = (text: string, details: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text }],
  details,
  isError: true,
})

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** How often an idle chief checks the truth, and how long it may hold a process for one wake. */
const defaultSleepMs = 60_000

export default function (pi: ExtensionAPI): void {
  let sessionId: string | undefined
  let ctx: ExtensionContext | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let noticeWatcher: ReturnType<typeof watch> | undefined
  /** Notices this process already delivered, so two watch events cannot wake twice. */
  const deliveredNotices = new Set<string>()
  /** The workstreams this session speaks for, refreshed on each attention wake. */
  let heartbeatWorkstreams: ReadonlyArray<string> = []
  /** The Harness this session's chief runs on, opened once per session. */
  let harness: any
  let context: any
  let rootConversation: any
  let armTimer: ReturnType<typeof setTimeout> | undefined
  let shuttingDown = false
  /** The plan this session reported to the model, per session: apply may only name it. */
  const plans = new Map<string, unknown>()

  const read = async (): Promise<ReadonlyArray<unknown>> => {
    const result = await pi.exec(process.execPath, [...cliArgs(), "status", "--json"], {
      cwd: root,
      timeout: 30_000,
    })
    if (result.code !== 0)
      throw new Error(result.stderr.trim() || "factory status exited " + result.code)
    const parsed: unknown = JSON.parse(result.stdout)
    return Array.isArray(parsed) ? parsed : []
  }

  const run = async (
    argv: ReadonlyArray<string>,
    at: string,
  ): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> =>
    await pi.exec(process.execPath, [...argv], { cwd: at, timeout: 600_000 })

  /**
   * Publish this session's presence: one `attention.status` record per wake, with the
   * workstreams it speaks for. The record, not a bare timestamp, is what a reader classifies;
   * a shutdown writes the explicit stopped marker so a dead chief is never a silent absence.
   */
  const writeHeartbeat = async (input?: {
    readonly stopped?: boolean | undefined
  }): Promise<void> => {
    if (sessionId === undefined) return
    const chief = await chiefModule()
    const beat = chief.attentionHeartbeat({
      host: hostname(),
      actor: sessionId,
      workstreams: heartbeatWorkstreams,
      ttl: 60,
      at: new Date().toISOString(),
    })
    const directory = join(factoryHome(), "extensions")
    await mkdir(directory, { recursive: true })
    await writeFile(
      join(directory, encodeURIComponent(sessionId) + ".json"),
      JSON.stringify({
        ...beat,
        session: sessionId,
        pid: process.pid,
        stopped: input?.stopped === true,
      }) + "\n",
    )
  }

  /** Where this session's board notices and their acknowledgements live. */
  const noticeDir = (): string =>
    join(factoryHome(), "board", "notices", encodeURIComponent(sessionId ?? "session"))

  /**
   * Deliver every unacknowledged board notice once, then write the ack the factory waits on.
   *
   * A notice is the factory's push edge through the board; the ack is what lets the receipt say
   * the channel woke this session rather than "posted and hoped". A malformed notice is skipped,
   * never acknowledged, so a later fix can deliver it.
   */
  const deliverNotices = async (): Promise<void> => {
    if (sessionId === undefined) return
    const directory = noticeDir()
    const names = await readdir(directory).catch(() => [] as string[])
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const id = name.slice(0, -".json".length)
      if (deliveredNotices.has(id)) {
        // Delivered once in this process. A retry that reuses the id is still a real notice on
        // disk; acknowledge it without injecting again, or the sender waits out the window and
        // falls back even though the session already saw it.
        if (!names.includes(id + ".ack"))
          await writeFile(join(directory, id + ".ack"), new Date().toISOString() + "\n").catch(
            () => undefined,
          )
        continue
      }
      if (names.includes(id + ".ack") || names.includes(id + ".claim")) continue
      const text = await readFile(join(directory, name), "utf8").catch(() => undefined)
      if (text === undefined) continue
      let notice: any
      try {
        notice = JSON.parse(text)
      } catch {
        continue
      }
      if (notice?.session !== sessionId || typeof notice.text !== "string") continue
      // Claim before injecting. A reload can leave two watchers on one directory; both can pass
      // an ack check before either writes the ack. O_EXCL is the one atomic decision.
      const claimed = await open(join(directory, id + ".claim"), "wx").then(
        async (handle) => {
          await handle.close()
          return true
        },
        () => false,
      )
      if (!claimed) continue
      deliveredNotices.add(id)
      try {
        pi.sendMessage(
          {
            customType: "factory",
            content: notice.text,
            display: true,
            details: { boardNotice: id },
          },
          // Steer, not followUp: a followUp that Pi does not consume can be re-injected on a
          // later turn, which is indistinguishable from a fresh notice. A steer is consumed by
          // the current run and cannot outlive it as a duplicate.
          { triggerTurn: true, deliverAs: "steer" },
        )
        await writeFile(join(directory, id + ".ack"), new Date().toISOString() + "\n").catch(
          () => undefined,
        )
      } catch (cause) {
        deliveredNotices.delete(id)
        await rm(join(directory, id + ".claim"), { force: true }).catch(() => undefined)
        throw cause
      }
    }
  }

  /** The Pi session's transcript file, or undefined before the session has said anything. */
  const sessionFile = (): string | undefined => ctx?.sessionManager.getSessionFile()

  /**
   * Import the Pi conversation into the chief's durable conversation, one commit per tail.
   *
   * This is the answer to "make the chief conversation durable" that this pass can honestly give:
   * the transcript is committed into the session's own journal, its cursor is a line count in the
   * attention checkpoint, and the next process resumes from the same file. Generation is still
   * this session's (see the module doc), which is why the entries are records, not model messages:
   * a synthetic `pi.assistant` entry would claim a turn Pi Durable never produced.
   */
  const importTranscript = async (
    chief: Record<string, any>,
    imported: number,
  ): Promise<number> => {
    const file = sessionFile()
    if (file === undefined || rootConversation === undefined) return imported
    const text = await readFile(file, "utf8").catch(() => "")
    if (text === "") return imported
    const next = chief.chiefImport({ transcript: chief.readTranscript(text), imported })
    if (!next.fresh) return next.imported
    await rootConversation.commit(async (tx: any) => {
      await tx.appendEntry(rootConversation.id, {
        kind: "chief.import",
        data: {
          session: sessionId ?? "",
          file,
          from: imported,
          to: next.imported,
          turns: next.turns,
        },
      })
    }, context)
    return next.imported
  }

  /**
   * The attention task: read the truth on every wake, tell this session only what is new, commit
   * what it printed with the sleep that follows.
   *
   * It closes over the session because the task *is* this session's: the message goes to the Pi
   * session that owns the journal, and the journal is addressed by that session's id.
   */
  const attentionTask = (durable: Record<string, any>, session: string): unknown =>
    durable.defineTask({
      name: "factory.chief.attention",
      version: 1,
      initial: () => ({ phase: "read", printed: {}, imported: 0, announcements: 0 }),
      phases: {
        read: async (task: any, runtime: any, invocation: any) => {
          const chief = await chiefModule()
          const checkpoint = chief.decodeChiefCheckpoint(task.state.checkpoint)
          const sleepMs =
            typeof task.input?.sleepMs === "number" ? task.input.sleepMs : defaultSleepMs
          if (shuttingDown) {
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "aborted" } }),
              invocation,
            )
            return
          }
          let wake: { announce: string | null; checkpoint: unknown } = {
            announce: null,
            checkpoint,
          }
          try {
            const rows = await read()
            heartbeatWorkstreams = (rows as ReadonlyArray<any>)
              .filter((row) => row.notify?.session === session)
              .map((row) => String(row.id))
            await writeHeartbeat().catch(() => undefined)
            const imported = await importTranscript(chief, checkpoint.imported)
            wake = chief.chiefWake({
              rows,
              session,
              checkpoint: { ...checkpoint, imported },
              at: new Date().toISOString(),
            })
          } catch (cause: unknown) {
            // A wake that cannot read the truth is a wake that sleeps. Faulting the task would end
            // this session's attention for the life of the journal over one failed exec, and the
            // next wake is a sleep away.
            runtime.report(cause)
          }
          if (wake.announce !== null && !shuttingDown) {
            pi.sendMessage(
              {
                customType: "factory",
                content: wake.announce,
                display: true,
                details: { workstreams: wake.announce.split("\n").length },
              },
              // The same rule as a notice: one attention line, consumed by this wake.
              { triggerTurn: true, deliverAs: "steer" },
            )
          }
          // The checkpoint and the next sleep are one commit: a process that dies between them
          // would either reprint a line or sleep without having recorded what it printed.
          await runtime.commit(
            () => ({
              status: "sleeping",
              until: runtime.now() + sleepMs,
              checkpoint: { phase: "read", ...wake.checkpoint },
            }),
            invocation,
          )
        },
      },
      abort: async (_task: any, runtime: any, invocation: any) => {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          invocation,
        )
      },
    })

  /**
   * The host arm for `onWake`: a Node timer, and `resume()` when it fires.
   *
   * Pi Durable arms no timer of its own once a host takes the wake, so this is what makes a
   * sleeping chief a scheduled chief. `active` means work can run now, which is a zero delay.
   */
  const arm = (wake: { readonly active: boolean; readonly at?: number }): void => {
    if (armTimer !== undefined) clearTimeout(armTimer)
    armTimer = undefined
    if (shuttingDown || harness === undefined) return
    const delay =
      wake.at === undefined ? (wake.active ? 0 : undefined) : Math.max(0, wake.at - Date.now())
    if (delay === undefined) return
    armTimer = setTimeout(() => {
      armTimer = undefined
      harness?.resume()
    }, delay)
  }

  /** Open this session's chief journal, install the attention task, and resume it. */
  const openChief = async (initial: ExtensionContext): Promise<void> => {
    const session = initial.sessionManager.getSessionId()
    const chief = await chiefModule()
    // One process writes a storage at a time: a second open without closing the first would be two
    // writers on one journal, so an extension that starts twice closes what it opened.
    if (harness !== undefined) {
      const previous = harness
      harness = undefined
      rootConversation = undefined
      await previous.close(context).catch(() => undefined)
    }
    const durable: Record<string, any> = await import(
      atModule(join("pi-durable", "dist", "index.js"))
    )
    const jsonl: Record<string, any> = await import(
      atModule(join("pi-durable", "dist", "storage", "jsonl", "node.js"))
    )
    const chord: Record<string, any> = await import(
      atModule(join("chord", "dist", "context", "index.js"))
    )
    context = chord.BACKGROUND_CONTEXT
    const directory = chief.chiefDir({ session, home: factoryHome() })
    await mkdir(directory, { recursive: true })
    const storage = await jsonl.openNodeJsonlStorage(directory, context)
    // The same catalog the durable worker builds, resolved only if something asks for it: the
    // chief's own turns are still this Pi session's, so nothing on this harness generates yet.
    const modelsModule: Record<string, any> = await import(
      atModule(join("pi-ai", "dist", "models.js"))
    )
    const opencode: Record<string, any> = await import(
      atModule(join("pi-ai", "dist", "providers", "opencode-go.js"))
    )
    let catalog: unknown
    const models = (): unknown => {
      if (catalog === undefined) {
        const built = modelsModule.createModels()
        built.setProvider(opencode.opencodeGoProvider())
        catalog = built
      }
      return catalog
    }
    const task = attentionTask(durable, session)
    const registry = durable.createRegistry()
    registry.install(durable.defineExtension({ name: "chief", tasks: [task] }))
    harness = await durable.Harness.open(storage, { models, registry, onWake: arm }, context)
    rootConversation = await harness.root(context)
    // A journal that already carries the attention task resumes it; only a chief whose journal
    // has none is given one, so an extension reload never runs two attention tasks on one session.
    const live = await harness.inspect(context)
    const running = live.tasks.some(
      (existing: any) => existing.record?.kind === "factory.chief.attention",
    )
    if (!running && !shuttingDown) {
      await rootConversation.commit(
        (tx: any) =>
          tx.createTask(
            task,
            { session, sleepMs: defaultSleepMs },
            { ownership: { kind: "conversation" } },
          ),
        context,
      )
    }
    harness.resume()
    arm(harness.wake())
  }

  pi.on("session_start", async (_event, initial) => {
    ctx = initial
    sessionId = initial.sessionManager.getSessionId()
    shuttingDown = false
    await writeHeartbeat().catch((cause: unknown) => {
      initial.ui.notify("factory heartbeat: " + reason(cause), "error")
    })
    heartbeat = setInterval(() => {
      void writeHeartbeat().catch(() => undefined)
    }, 20_000)
    // The notice watcher is the board's wake: notifyPass posts a file, this delivers it and
    // answers with the ack file. A missing directory is created rather than treated as an error.
    await mkdir(noticeDir(), { recursive: true }).catch(() => undefined)
    await deliverNotices().catch((cause: unknown) => {
      initial.ui.notify("factory notices: " + reason(cause), "error")
    })
    noticeWatcher = watch(noticeDir(), () => {
      void deliverNotices().catch(() => undefined)
    })
    // A chief that cannot open its journal is a chief that cannot be woken; it says so once and
    // leaves the rest of the extension (the handoff tool) usable.
    await openChief(initial).catch((cause: unknown) => {
      initial.ui.notify("factory chief: " + reason(cause), "error")
    })
  })

  pi.on("session_shutdown", async () => {
    shuttingDown = true
    // The explicit stopped marker is the difference between "no heartbeat yet" and "this chief
    // shut down", which is the fact a chief's peer needs to route around it.
    await writeHeartbeat({ stopped: true }).catch(() => undefined)
    if (armTimer !== undefined) clearTimeout(armTimer)
    armTimer = undefined
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
    noticeWatcher?.close()
    noticeWatcher = undefined
    const closing = harness
    harness = undefined
    rootConversation = undefined
    await closing?.close(context).catch(() => undefined)
  })

  /**
   * The prompt section: what a chief is, said once, before the first turn that could hand off.
   *
   * It is a `before_agent_start` contribution rather than a slash command because the whole
   * point is that a human says "take this over" in the conversation and the model knows the
   * surface exists without being taught a command.
   */
  pi.on("before_agent_start", async (event) => {
    const section = [
      "## factory",
      "This session can be handed to a durable chief with the `factory_handoff` tool.",
      "Reporting the plan is free; applying it creates a room, a workstream and a durable",
      "worker around this checkout, and is only done after the human confirms the plan.",
      "A durable chief wakes on factory attention rather than on prompts.",
    ].join("\n")
    if (event.systemPrompt.includes("## factory")) return {}
    return { systemPrompt: event.systemPrompt + "\n\n" + section }
  })

  pi.registerTool({
    name: "factory_handoff",
    label: "factory handoff",
    description:
      "Hand this conversation to a durable chief. Without `confirmed`, report the plan and create nothing: the room (created around pi's working directory), the workstream, the first ticket the conversation names, the transcript file the chief conversation is imported from, and the notify target. With `confirmed: true` and the `planId` from the plan the human read, apply it: create the room, adopt the workstream with that room and this session's board notify target, set the room-bound durable worker, write the handoff record (mandate and session file), and queue the first event. It never applies a plan this session did not report.",
    promptSnippet: "Hand this conversation to a durable chief",
    promptGuidelines: [
      "Call factory_handoff with no arguments to get the plan; read it back to the human in the conversation and wait for them to agree.",
      "Only call it again with the plan's id and `confirmed: true` after the human agrees: it creates a room and a workstream in their checkout.",
      "The mandate is the conversation itself; pass `mandate` only to say in one sentence what the chief is being handed.",
    ],
    parameters: Type.Object({
      mandate: Type.Optional(
        Type.String({
          description:
            "One sentence saying what the chief is handed. Default: the human conversation so far, read from this session's transcript.",
        }),
      ),
      project: Type.Optional(
        Type.String({
          description: "The Linear project the workstream reports to. Default: tackle.",
        }),
      ),
      root: Type.Optional(
        Type.String({ description: "Where rooms live. Default: .room beside the checkout." }),
      ),
      planId: Type.Optional(
        Type.String({
          description: "The id of the plan this session reported, for `confirmed: true`.",
        }),
      ),
      confirmed: Type.Optional(
        Type.Boolean({
          description:
            "Apply the plan the human read. Never set this before the plan has been reported and the human agreed.",
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        readonly mandate?: string
        readonly project?: string
        readonly root?: string
        readonly planId?: string
        readonly confirmed?: boolean
      },
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      toolContext: ExtensionContext,
    ): Promise<ToolResult> {
      ctx = toolContext
      const session = toolContext.sessionManager.getSessionId()
      sessionId = session
      try {
        const chief = await chiefModule()
        // The first ticket and the mandate come from the human conversation; a mandate parameter
        // narrows what was said, it does not replace it with a shell incantation.
        const file = toolContext.sessionManager.getSessionFile()
        const text = file === undefined ? "" : await readFile(file, "utf8").catch(() => "")
        const turns: ReadonlyArray<{ readonly role: string; readonly text: string }> =
          text === "" ? [] : chief.readTranscript(text).turns
        const conversation = turns
          .slice(-40)
          .map((turn) => turn.role + ": " + turn.text)
          .join("\n")
        const mandate =
          params.mandate !== undefined && params.mandate.trim() !== ""
            ? params.mandate
            : conversation
        if (mandate === "")
          return failed(
            "factory handoff: there is no conversation to hand over yet, and no mandate was given. Talk to the human first, or pass `mandate`.",
            { session, sessionFile: file ?? null },
          )
        if (params.confirmed === true) {
          const applied = chief.handoffApply({
            plan: plans.get(session),
            planId: params.planId,
            confirmed: true,
          })
          if (applied.ok !== true)
            return failed("factory handoff: " + applied.reason, { session, planId: params.planId })
          const plan = applied.plan
          const steps: Array<{ readonly argv: ReadonlyArray<string>; readonly code: number }> = []
          for (const command of plan.commands as ReadonlyArray<ReadonlyArray<string>>) {
            const argv =
              command[0] === "room"
                ? [...roomArgs(), ...command.slice(1)]
                : [...cliArgs(), ...command.slice(1)]
            const result = await run(argv, plan.room.repo)
            steps.push({ argv, code: result.code })
            if (result.code !== 0)
              return failed(
                "factory handoff: `" +
                  command.join(" ") +
                  "` exited " +
                  result.code +
                  "\n" +
                  (result.stderr.trim() || result.stdout.trim()),
                { session, planId: plan.id, steps },
              )
          }
          // The record is written after the commands succeed, so a handoff that failed halfway
          // leaves the journal saying "planned, not applied" rather than claiming a chief exists.
          const record = chief.handoffRecord({ plan, at: new Date().toISOString() })
          const target = chief.handoffFile({ session, home: factoryHome() })
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, JSON.stringify(record, null, 2) + "\n")
          plans.delete(session)
          return ok(
            [
              "factory handoff applied",
              "  room        " + plan.room.id + " at " + plan.room.root,
              "  workstream  " + plan.workstream.id + " (" + plan.workstream.path + ")",
              "  ticket      " + (plan.ticket ?? "none: the mandate is the first piece of work"),
              "  transcript  " + (plan.transcript ?? "none: this session has no file yet"),
              "  notify      " + plan.notify.session + " (" + plan.notify.transport + ")",
              "  worker      " + plan.worker,
              "  record      " + target,
              "  event       handoff queued for " + plan.workstream.id,
            ].join("\n"),
            { session, planId: plan.id, record: target, steps },
          )
        }
        const plan = chief.handoffPlan({
          cwd: toolContext.cwd,
          session,
          mandate,
          transcript: file,
          project: params.project ?? "tackle",
          worker: "node " + join(checkout, "scripts", "factory-durable-worker.mjs"),
          root: params.root,
        })
        plans.set(session, plan)
        return ok(
          [
            "factory handoff plan " + plan.id,
            "  room        " +
              plan.room.id +
              " at " +
              plan.room.root +
              " (repo " +
              plan.room.repo +
              ")",
            "  workstream  " + plan.workstream.id + " reporting to " + plan.workstream.project,
            "  path        " + plan.workstream.path,
            "  ticket      " + (plan.ticket ?? "none: the mandate is the first piece of work"),
            "  transcript  " + (plan.transcript ?? "none: this session has no file yet"),
            "  notify      " + plan.notify.session + " (" + plan.notify.transport + ")",
            "  worker      " + plan.worker,
            "  steps",
            ...plan.commands.map((command: ReadonlyArray<string>) => "    " + command.join(" ")),
            "Nothing has been created. Apply it with this id and `confirmed: true` once the human agrees.",
          ].join("\n"),
          { session, planId: plan.id },
        )
      } catch (cause: unknown) {
        return failed("factory handoff: " + reason(cause), { session })
      }
    },
  })

  pi.registerCommand("factory-inbox", {
    description: "Read the current factory truth for this session's board notifications.",
    handler: async (_args, commandContext) => {
      ctx = commandContext
      const chief = await chiefModule()
      sessionId = commandContext.sessionManager.getSessionId()
      const rows = await read()
      const lines = rows
        .filter((row: any) => row.notify?.session === sessionId)
        .filter((row: any) => (row.notify?.transport ?? "intercom") === "board")
        .map((row: any) => chief.attentionLine(row))
      commandContext.ui.notify(
        lines.length === 0 ? "factory: nothing to report" : lines.join("\n"),
        "info",
      )
    },
  })
}
