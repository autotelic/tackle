/**
 * board as a pi extension: peer mail on the session side.
 *
 * The mailbox procedures and the peer/DID decisions live in `src/mailbox/peer.ts`, which is
 * tested with a fake transport. This file is the delivery edge:
 *
 *   - `board_who` lists the DIDs this session has resolved;
 *   - `board_post` posts a sealed envelope to a known peer;
 *   - `board_read` pages this session's mailbox, wakes the Pi session once per message, and
 *     acknowledges the delivery with the session's executor lease.
 *
 * The identity is stable for the executor lease: one did:key written under
 * `FACTORY_HOME/board/identity/<workstream>.json`, so a restart answers the same DID.
 *
 * This file is not typechecked by the package: pi loads it and strips the types itself.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const boardModule = async (): Promise<Record<string, any>> => {
  const built = join(root, "dist", "mailbox", "peer.js")
  const source = join(root, "src", "mailbox", "peer.ts")
  return await import(pathToFileURL(existsSync(built) ? built : source).href)
}

const factoryHome = (): string =>
  process.env.FACTORY_HOME === undefined || process.env.FACTORY_HOME === ""
    ? join(homedir(), ".factory")
    : process.env.FACTORY_HOME

const selfUrl = (): string => process.env.BOARD_MAILBOX_URL ?? "http://127.0.0.1:4781"

const workstream = (ctx: ExtensionContext | undefined): string =>
  process.env.EXECUTOR_WORKSTREAM ?? ctx?.sessionManager.getSessionId() ?? "session"

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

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

export default function (pi: ExtensionAPI): void {
  let ctx: ExtensionContext | undefined
  let identity: any
  let ledger: any
  let lease: { leaseId: string; generation: number } | undefined

  const identityOf = async (): Promise<any> => {
    if (identity !== undefined) return identity
    const peer = await boardModule()
    identity = await peer.sessionIdentity({ home: factoryHome(), workstream: workstream(ctx) })
    ledger = new peer.WakeLedger()
    return identity
  }

  const client = async (): Promise<any> => {
    const peer = await boardModule()
    const mine = await identityOf()
    return peer.createBoardClient({
      did: mine.did,
      selfUrl: selfUrl(),
      directory: peer.diskPeerDirectory(factoryHome()),
      transport: peer.httpTransport(),
      ...(lease === undefined ? {} : lease),
    })
  }

  /** Take the mailbox lease once, so an arriving message can be acknowledged under a fence. */
  const ensureLease = async (): Promise<void> => {
    if (lease !== undefined) return
    const mine = await identityOf()
    const expiresAt =
      process.env.EXECUTOR_EXPIRES_AT ?? new Date(Date.now() + 5 * 60 * 1000).toISOString()
    const response = await fetch(selfUrl() + "/xrpc/dev.autotelic.mailbox.acquire", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        did: mine.did,
        harness: { $type: "pi", sessionId: ctx?.sessionManager.getSessionId() },
        expiresAt,
      }),
    })
    const body: any = await response.json().catch(() => undefined)
    if (body?.ok === true)
      lease = { leaseId: body.value.leaseId, generation: body.value.generation }
  }

  pi.on("session_start", async (_event, initial) => {
    ctx = initial
    // A board without a running mailbox is still a board: the identity and peer directory work,
    // and the tools report the transport failure when they are used.
    await identityOf().catch((cause: unknown) => {
      initial.ui.notify("board identity: " + reason(cause), "error")
    })
  })

  pi.on("before_agent_start", async (event) => {
    const section = [
      "## board",
      "This session is a board peer with a stable DID tied to its executor lease.",
      "Use `board_who` to see known peers, `board_post` to send an envelope, and `board_read`",
      "to pull this session's mail. `board_read` wakes this session once per message and",
      "acknowledges the delivery; a duplicate delivery does not start a second turn.",
    ].join("\n")
    if (event.systemPrompt.includes("## board")) return {}
    return { systemPrompt: event.systemPrompt + "\n\n" + section }
  })

  pi.registerTool({
    name: "board_who",
    label: "board who",
    description:
      "List the board peers this session has resolved. Each peer carries the DID and the endpoint its DID document advertised.",
    parameters: Type.Object({}),
    promptSnippet: "List known board peers",
    promptGuidelines: ["Call board_who before posting when you do not know which peers are known."],
    execute: async () => {
      try {
        const known = await (await client()).who()
        return ok(
          known.length === 0
            ? "no board peers"
            : known.map((peer: any) => peer.did + "  " + peer.url).join("\n"),
          { peers: known },
        )
      } catch (cause: unknown) {
        return failed("board_who: " + reason(cause), {})
      }
    },
  })

  pi.registerTool({
    name: "board_post",
    label: "board post",
    description:
      "Post an encrypted envelope to a board peer. Supply the peer's `did`, the `envelope` object, and optionally the `url` of its DID document to resolve the endpoint first. The post goes to the endpoint the document advertised, never to a configured peers file.",
    parameters: Type.Object({
      did: Type.String(),
      envelope: Type.Unknown(),
      url: Type.Optional(Type.String()),
    }),
    promptSnippet: "Post an envelope to a board peer",
    promptGuidelines: [
      "Use board_post only with a sealed envelope whose aad recipient matches the peer DID.",
      "Pass `url` when the peer is not known yet: it resolves the DID document and remembers the endpoint.",
    ],
    execute: async (_id, params) => {
      try {
        const board = await client()
        if (params.url !== undefined) await board.addPeer({ did: params.did, url: params.url })
        await ensureLease()
        const result = await (
          await client()
        ).post({
          did: params.did,
          envelope: params.envelope,
        })
        return result.ok
          ? ok("posted to " + params.did, { status: result.status })
          : failed("board_post: HTTP " + result.status, { status: result.status })
      } catch (cause: unknown) {
        return failed("board_post: " + reason(cause), {})
      }
    },
  })

  pi.registerTool({
    name: "board_read",
    label: "board read",
    description:
      "Page this session's mailbox after `afterSeq`, wake the session once for each new message, and acknowledge each delivery. A duplicate delivery is acknowledged without waking twice; an already acked message is skipped.",
    parameters: Type.Object({
      afterSeq: Type.Optional(Type.Number()),
    }),
    promptSnippet: "Read this session's board mail and acknowledge it",
    promptGuidelines: [
      "Call board_read when you want to receive peer mail; it acknowledges what it wakes. Ask again with the returned throughSeq to continue.",
    ],
    execute: async (_id, params) => {
      try {
        await ensureLease()
        const board = await client()
        const page = await board.read({ afterSeq: params.afterSeq ?? 0 })
        const peer = await boardModule()
        const result = await peer.drain({
          arrivals: page.events,
          ledger,
          wake: (arrival: any) => {
            const body = arrival.record === undefined ? "" : JSON.stringify(arrival.record)
            const ref = peer.messageRefOf(arrival)
            pi.sendMessage(
              {
                customType: "board",
                content:
                  "board: mail from " +
                  (ref?.senderDid ?? "unknown") +
                  (body === "" ? "" : "\n" + body),
                display: true,
                details: { message: ref },
              },
              { triggerTurn: true, deliverAs: "followUp" },
            )
          },
          acknowledge: (ref: any) => board.acknowledge(ref),
        })
        return ok("woke " + result.woken + ", acknowledged " + result.acknowledged, {
          ...result,
          throughSeq: page.throughSeq,
          events: page.events.length,
        })
      } catch (cause: unknown) {
        return failed("board_read: " + reason(cause), {})
      }
    },
  })
}
