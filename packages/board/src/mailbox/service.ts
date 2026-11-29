import { createServer, type IncomingMessage } from "node:http"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  ack,
  acquire,
  deliver,
  decodeMailboxSnapshot,
  empty,
  list,
  release,
  send,
  type Failure,
  type Harness,
  type MailboxState,
  type Result as ProcedureResult,
} from "@autotelic/protocol"
import { Data, Option } from "effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { json } from "../http.ts"
import {
  admitMail,
  decodeMailSnapshot,
  emptyMail,
  fromMailSnapshot,
  listByTopic,
  mailSnapshot,
  type MailState,
} from "./mail.ts"

/*
 * The mailbox as a process: the Rat King procedures over HTTP, one in-memory log.
 *
 * Binding is the caller's decision (loopback by default). There is no auth here yet, so the
 * service is a local endpoint, not a federated one; the sender DID is the body's claim until
 * a signed envelope check exists.
 */

const MessageRef = Schema.Struct({ senderDid: Schema.String, messageId: Schema.String })

const HarnessBody = Schema.Struct({
  $type: Schema.String,
  sessionId: Schema.optional(Schema.String),
  paneId: Schema.optional(Schema.String),
  executionId: Schema.optional(Schema.String),
})

const SendBody = Schema.Struct({
  actorDid: Schema.optional(Schema.String),
  envelope: Schema.optional(Schema.Unknown),
  record: Schema.optional(Schema.Unknown),
  leaseId: Schema.optional(Schema.String),
  generation: Schema.optional(Schema.Finite),
  woke: Schema.optional(Schema.Boolean),
  resolvedFrom: Schema.optional(Schema.String),
})

const DeliverBody = Schema.Struct({
  message: MessageRef,
  recipientDid: Schema.String,
  leaseId: Schema.String,
  generation: Schema.Finite,
})

const AckBody = DeliverBody

const AcquireBody = Schema.Struct({
  did: Schema.String,
  harness: HarnessBody,
  expiresAt: Schema.String,
  leaseId: Schema.optional(Schema.String),
  generation: Schema.optional(Schema.Finite),
})

const ReleaseBody = Schema.Struct({
  did: Schema.String,
  leaseId: Schema.String,
  generation: Schema.Finite,
})

interface MailboxSendInput {
  readonly envelope: unknown
  leaseId?: string
  generation?: number
  woke?: boolean
  resolvedFrom?: string
}

class MailboxStateError extends Data.TaggedError("MailboxStateError")<{
  readonly path: string
  readonly reason: string
}> {}

interface MailboxAcquireInput {
  readonly did: string
  readonly harness: Harness
  readonly expiresAt: string
  leaseId?: string
  generation?: number
}

const toMap = <K, V>(entries: ReadonlyArray<{ readonly key: K; readonly value: V }>): Map<K, V> => {
  const map = new Map<K, V>()
  for (const entry of entries) map.set(entry.key, entry.value)
  return map
}

/** Load a snapshot; a malformed file refuses to start rather than silently losing mail. */
const loadMailboxState = async (path: string): Promise<MailboxState> => {
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return empty()
  const json = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text)
  if (Result.isFailure(json)) throw new MailboxStateError({ path, reason: "the file is not JSON" })
  const decoded = decodeMailboxSnapshot(json.success)
  if (decoded === undefined)
    throw new MailboxStateError({ path, reason: "the file does not decode" })
  return {
    messages: toMap(decoded.messages),
    leases: toMap(decoded.leases),
    names: toMap(decoded.names),
    seq: decoded.seq,
  }
}

/** The inverse of load; temp + rename keeps a crash from truncating the log. */
const saveMailboxState = async (path: string, state: MailboxState): Promise<void> => {
  const snapshot = {
    messages: [...state.messages].map(([key, value]) => ({ key, value })),
    leases: [...state.leases].map(([key, value]) => ({ key, value })),
    names: [...state.names].map(([key, value]) => ({ key, value })),
    seq: state.seq,
  }
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + ".tmp"
  await writeFile(temporary, JSON.stringify(snapshot) + "\n")
  await rename(temporary, path)
}

/** Mail has its own file so the Rat King snapshot keeps its exact wire shape. */
const loadMailState = async (path: string): Promise<MailState> => {
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return emptyMail()
  const json = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text)
  if (Result.isFailure(json)) return emptyMail()
  const decoded = decodeMailSnapshot(json.success)
  return decoded === undefined ? emptyMail() : fromMailSnapshot(decoded)
}

const saveMailState = async (path: string, state: MailState): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  const temporary = path + ".tmp"
  await writeFile(temporary, JSON.stringify(mailSnapshot(state)) + "\n")
  await rename(temporary, path)
}

const failureStatus = (failure: Failure): number => {
  switch (failure._tag) {
    case "Conflict":
    case "LeaseHeld":
    case "InvalidTransition":
      return 409
    case "LeaseMismatch":
    case "RoleUnresolved":
      return 403
    case "Retired":
      return 410
    case "MessageNotFound":
      return 404
    case "UnsupportedEnvelope":
      return 422
  }
}

type Reply = { readonly status: number; readonly body: unknown }

const okay = <A>(result: ProcedureResult<A>): Reply =>
  result.ok ? { status: 200, body: result } : { status: failureStatus(result.error), body: result }

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let text = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      text += chunk
    })
    request.on("end", () => resolve(text))
    request.on("error", reject)
  })

/** Text to an unshaped JSON value; route schemas narrow it next. */
const decodeMailboxJson = (text: string): Option.Option<unknown> => {
  const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Unknown))(text)
  return Result.isSuccess(decoded) ? Option.some(decoded.success) : Option.none()
}

const handleMailboxRequest = async (
  state: MailboxState,
  mail: MailState,
  request: IncomingMessage,
  now: number,
): Promise<Reply> => {
  const url = new URL(request.url ?? "/", "http://mailbox")
  const route = url.pathname
  if (route === "/health" && request.method === "GET")
    return { status: 200, body: { ok: true, seq: state.seq } }
  if (route === "/xrpc/dev.autotelic.mailbox.list" && request.method === "GET") {
    const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0")
    if (!Number.isFinite(afterSeq))
      return { status: 400, body: { error: "afterSeq must be a number" } }
    const topic = url.searchParams.get("topic")
    if (topic !== null) return { status: 200, body: listByTopic(mail, { topic, afterSeq }) }
    const recipientDid = url.searchParams.get("recipientDid")
    if (recipientDid === null) return { status: 400, body: { error: "recipientDid is required" } }
    return { status: 200, body: list(state, { recipientDid, afterSeq }) }
  }
  if (request.method !== "POST") return { status: 405, body: { error: "method not allowed" } }
  const text = await readBody(request)
  const decoded = decodeMailboxJson(text)
  if (Option.isNone(decoded)) return { status: 400, body: { error: "invalid JSON" } }
  const value = decoded.value

  if (route === "/xrpc/dev.autotelic.mailbox.send") {
    const body = Schema.decodeUnknownResult(SendBody)(value)
    if (Result.isFailure(body)) return { status: 400, body: { error: "invalid send body" } }
    if (body.success.record !== undefined) {
      const admitted = admitMail(mail, body.success.record)
      if (admitted === undefined) return { status: 422, body: { error: "invalid mail record" } }
      return { status: 200, body: { ok: true, value: admitted } }
    }
    if (body.success.actorDid === undefined || body.success.envelope === undefined)
      return { status: 400, body: { error: "actorDid and envelope are required" } }
    const input: MailboxSendInput = { envelope: body.success.envelope }
    if (body.success.leaseId !== undefined) input.leaseId = body.success.leaseId
    if (body.success.generation !== undefined) input.generation = body.success.generation
    if (body.success.woke !== undefined) input.woke = body.success.woke
    if (body.success.resolvedFrom !== undefined) input.resolvedFrom = body.success.resolvedFrom
    return okay(send(state, input, body.success.actorDid, now))
  }
  if (route === "/xrpc/dev.autotelic.mailbox.deliver") {
    const body = Schema.decodeUnknownResult(DeliverBody)(value)
    if (Result.isFailure(body)) return { status: 400, body: { error: "invalid deliver body" } }
    return okay(deliver(state, body.success, now))
  }
  if (route === "/xrpc/dev.autotelic.mailbox.ack") {
    const body = Schema.decodeUnknownResult(AckBody)(value)
    if (Result.isFailure(body)) return { status: 400, body: { error: "invalid ack body" } }
    return okay(ack(state, body.success, now))
  }
  if (route === "/xrpc/dev.autotelic.mailbox.acquire") {
    const body = Schema.decodeUnknownResult(AcquireBody)(value)
    if (Result.isFailure(body)) return { status: 400, body: { error: "invalid acquire body" } }
    const harness: Harness = {
      $type: body.success.harness.$type,
      sessionId: body.success.harness.sessionId,
      paneId: body.success.harness.paneId,
      executionId: body.success.harness.executionId,
    }
    const input: MailboxAcquireInput = {
      did: body.success.did,
      harness,
      expiresAt: body.success.expiresAt,
    }
    if (body.success.leaseId !== undefined) input.leaseId = body.success.leaseId
    if (body.success.generation !== undefined) input.generation = body.success.generation
    return okay(acquire(state, input, now))
  }
  if (route === "/xrpc/dev.autotelic.mailbox.release") {
    const body = Schema.decodeUnknownResult(ReleaseBody)(value)
    if (Result.isFailure(body)) return { status: 400, body: { error: "invalid release body" } }
    return okay(release(state, body.success, now))
  }
  return { status: 404, body: { error: "not found" } }
}

export interface MailboxService {
  readonly url: string
  readonly close: () => Promise<void>
}

/** Start the mailbox on one host and port; the log lives for the process. */
export const startMailboxService = async ({
  host,
  port,
  statePath,
}: {
  readonly host: string
  readonly port: number
  readonly statePath?: string | undefined
}): Promise<MailboxService> => {
  const state = statePath === undefined ? empty() : await loadMailboxState(statePath)
  const mailStatePath = statePath === undefined ? undefined : statePath + ".mail.json"
  const mail = mailStatePath === undefined ? emptyMail() : await loadMailState(mailStatePath)
  const save = async (): Promise<void> => {
    if (statePath !== undefined) await saveMailboxState(statePath, state)
    if (mailStatePath !== undefined) await saveMailState(mailStatePath, mail)
  }
  const server = createServer((request, response) => {
    void handleMailboxRequest(state, mail, request, Date.now())
      .then(async (reply) => {
        if (reply.status === 200 && request.method === "POST") await save()
        json({ response, status: reply.status, body: reply.body })
      })
      .catch((cause: unknown) =>
        json({
          response,
          status: 500,
          body: { error: cause instanceof Error ? cause.message : String(cause) },
        }),
      )
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })
  // Port 0 asks the kernel for a free port; the caller cannot know which one from its input, so
  // the URL must come from the bound address rather than the requested port. A fixed port is
  // still reported exactly as given.
  const address = server.address()
  const boundPort = typeof address === "object" && address !== null ? address.port : port
  return {
    url: "http://" + host + ":" + boundPort,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
