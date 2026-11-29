// A value import, not `import type`: `webcrypto` is a merged const+namespace, and the type-only
// form binds the value's type (`webcrypto.Crypto`) instead of the namespace, so
// `webcrypto.CryptoKey` and `webcrypto.JsonWebKey` vanish from the module's type environment.
import { webcrypto } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { didKeyFromEd25519 } from "./did.ts"

// The board's tsconfig loads no DOM lib, so these are the only WebCrypto types in scope.
type CryptoKey = webcrypto.CryptoKey
type JsonWebKey = webcrypto.JsonWebKey

/*
 * Peers are resolved, not configured.
 *
 * `board peer add --did --url` fetches the DID document served at `url` and takes the board
 * endpoint from its `service` entry (or, when the document serves no service, from an
 * `alsoKnownAs` URL). There is no hand-maintained peers file: the DID document is the record,
 * and the directory here only remembers which documents this session has already resolved.
 */

export class PeerError extends Error {
  readonly _tag = "PeerError"
  constructor(message: string) {
    super(message)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === "string"

/** The endpoint a peer document advertises; a service entry wins over alsoKnownAs. */
const endpointOf = (value: unknown): string | undefined => {
  if (isString(value) && value.length > 0) return value
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = endpointOf(entry)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (isRecord(value)) {
    if (isString(value.uri)) return endpointOf(value.uri)
    if (isString(value.url)) return endpointOf(value.url)
    if (isString(value.serviceEndpoint)) return endpointOf(value.serviceEndpoint)
  }
  return undefined
}

const serviceTypes = (value: unknown): ReadonlyArray<string> => {
  if (isString(value)) return [value]
  if (Array.isArray(value)) return value.filter(isString)
  return []
}

const boardService = (document: Record<string, unknown>): string | undefined => {
  if (!Array.isArray(document.service)) return undefined
  for (const entry of document.service) {
    if (!isRecord(entry)) continue
    const endpoint = endpointOf(entry.serviceEndpoint)
    if (endpoint === undefined) continue
    const types = serviceTypes(entry.type)
    const board = types.some((type) => /board|mailbox/i.test(type))
    if (board || document.service.length === 1) return endpoint
  }
  return undefined
}

const alsoKnownAs = (document: Record<string, unknown>): string | undefined => {
  if (!Array.isArray(document.alsoKnownAs)) return undefined
  for (const entry of document.alsoKnownAs) {
    const endpoint = endpointOf(entry)
    if (endpoint !== undefined && /^https?:\/\//.test(endpoint)) return endpoint
  }
  return undefined
}

export interface Peer {
  readonly did: string
  readonly url: string
}

export interface DidDocument {
  readonly id?: string
  readonly alsoKnownAs?: ReadonlyArray<unknown>
  readonly service?: ReadonlyArray<unknown>
}

/** Read the board endpoint out of a resolved DID document. */
export const peerFromDocument = (did: string, value: unknown): Peer => {
  if (!isRecord(value)) throw new PeerError("the DID document is not an object")
  if (isString(value.id) && value.id !== did)
    throw new PeerError("the document names " + value.id + ", not " + did)
  const url = boardService(value) ?? alsoKnownAs(value)
  if (url === undefined) throw new PeerError(did + ": no board service endpoint or alsoKnownAs URL")
  return { did, url: url.replace(/\/+$/, "") }
}

export interface TransportResponse {
  readonly ok: boolean
  readonly status: number
  readonly json: unknown
}

/** The net is injectable so peer resolution and delivery are testable without a server. */
export interface PeerTransport {
  readonly fetchDocument: (url: string) => Promise<TransportResponse>
  readonly post: (url: string, body: unknown) => Promise<TransportResponse>
  readonly get: (url: string) => Promise<TransportResponse>
}

const responseOf = async (response: Response): Promise<TransportResponse> => ({
  ok: response.ok,
  status: response.status,
  json: await response.json().catch(() => undefined),
})

export const httpTransport = (fetcher: typeof fetch = fetch): PeerTransport => ({
  fetchDocument: async (url) => responseOf(await fetcher(url)),
  post: async (url, body) =>
    responseOf(
      await fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  get: async (url) => responseOf(await fetcher(url)),
})

/** Resolve a peer from the DID document served at `url`. */
export const resolvePeer = async (input: {
  readonly did: string
  readonly url: string
  readonly transport: PeerTransport
}): Promise<Peer> => {
  const document = await input.transport.fetchDocument(input.url)
  if (!document.ok)
    throw new PeerError(input.did + ": " + input.url + " answered HTTP " + document.status)
  return peerFromDocument(input.did, document.json)
}

/** Which peers this session knows, keyed by DID; endpoints travel with the DID. */
export interface PeerDirectory {
  readonly get: (did: string) => Promise<Peer | undefined>
  readonly all: () => Promise<ReadonlyArray<Peer>>
  readonly put: (peer: Peer) => Promise<void>
  readonly remove: (did: string) => Promise<void>
}

const peerPath = (home: string, did: string): string =>
  join(home, "board", "peers", encodeURIComponent(did) + ".json")

const decodePeer = (value: unknown): Peer | undefined => {
  if (!isRecord(value) || !isString(value.did) || !isString(value.url)) return undefined
  return { did: value.did, url: value.url }
}

/** One file per DID, so a peer is added or withdrawn without rewriting another's record. */
export const diskPeerDirectory = (home: string): PeerDirectory => ({
  get: async (did) => {
    const text = await readFile(peerPath(home, did), "utf8").catch(() => undefined)
    if (text === undefined) return undefined
    try {
      return decodePeer(JSON.parse(text))
    } catch {
      return undefined
    }
  },
  all: async () => {
    const directory = join(home, "board", "peers")
    const names = await readdir(directory).catch(() => [] as string[])
    const peers: Array<Peer> = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const text = await readFile(join(directory, name), "utf8").catch(() => undefined)
      if (text === undefined) continue
      try {
        const peer = decodePeer(JSON.parse(text))
        if (peer !== undefined) peers.push(peer)
      } catch {
        // A malformed peer file is skipped, never treated as a peer with no endpoint.
      }
    }
    return peers
  },
  put: async (peer) => {
    const path = peerPath(home, peer.did)
    await mkdir(join(home, "board", "peers"), { recursive: true })
    const temporary = path + ".tmp-" + process.pid
    await writeFile(temporary, JSON.stringify(peer) + "\n")
    await rename(temporary, path)
  },
  remove: async (did) => {
    await rm(peerPath(home, did), { force: true })
  },
})

/** An in-memory directory for tests and for a session that does not want a file. */
export const memoryPeerDirectory = (initial: ReadonlyArray<Peer> = []): PeerDirectory => {
  const peers = new Map(initial.map((peer) => [peer.did, peer]))
  return {
    get: async (did) => peers.get(did),
    all: async () => [...peers.values()],
    put: async (peer) => {
      peers.set(peer.did, peer)
    },
    remove: async (did) => {
      peers.delete(did)
    },
  }
}

/** The one stable identity a session keeps: a did:key written once per executor workstream. */
export interface SessionIdentity {
  readonly did: string
  readonly privateKey: CryptoKey
}

const identityPath = (home: string, workstream: string): string =>
  join(home, "board", "identity", encodeURIComponent(workstream) + ".json")

interface StoredIdentity {
  readonly did: string
  readonly privateKeyJwk: JsonWebKey
}

const decodeIdentity = (value: unknown): StoredIdentity | undefined => {
  if (!isRecord(value) || !isString(value.did) || !isRecord(value.privateKeyJwk)) return undefined
  return { did: value.did, privateKeyJwk: value.privateKeyJwk as JsonWebKey }
}

/**
 * Load the DID tied to this executor lease, or mint one and write it down.
 *
 * The workstream is the lease's stable name; the key is the identity. A restarted session reads
 * the same file, so a peer that replied to the DID reaches the same mailbox it did before.
 */
export const sessionIdentity = async (input: {
  readonly home: string
  readonly workstream: string
}): Promise<SessionIdentity> => {
  const path = identityPath(input.home, input.workstream)
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text !== undefined) {
    try {
      const stored = decodeIdentity(JSON.parse(text))
      if (stored !== undefined) {
        const privateKey = await crypto.subtle.importKey(
          "jwk",
          stored.privateKeyJwk,
          { name: "Ed25519" },
          true,
          ["sign"],
        )
        return { did: stored.did, privateKey }
      }
    } catch {
      // A malformed identity is re-minted below; it is a local key, not a peer's claim.
    }
  }
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as {
    readonly publicKey: CryptoKey
    readonly privateKey: CryptoKey
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const did = didKeyFromEd25519(raw)
  const privateKeyJwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  const stored: StoredIdentity = { did, privateKeyJwk }
  await mkdir(join(input.home, "board", "identity"), { recursive: true })
  const temporary = path + ".tmp-" + process.pid
  await writeFile(temporary, JSON.stringify(stored) + "\n", { mode: 0o600 })
  await rename(temporary, path)
  return { did, privateKey: pair.privateKey }
}

export interface Arrival {
  readonly receipt?: {
    readonly message?: { readonly senderDid?: string; readonly messageId?: string }
    readonly state?: string
  }
  readonly record?: unknown
}

export type MessageRef = { readonly senderDid: string; readonly messageId: string }

export const messageRefOf = (arrival: Arrival): MessageRef | undefined => {
  const message = arrival.receipt?.message
  if (message === undefined || !isString(message.senderDid) || !isString(message.messageId))
    return undefined
  return { senderDid: message.senderDid, messageId: message.messageId }
}

const refKey = (ref: MessageRef): string => ref.senderDid + "\u0000" + ref.messageId

/**
 * Wake once per message, not once per delivery.
 *
 * The mailbox is at-least-once: a delivery can be replayed before its ack lands. The ledger is
 * the session's memory of what already woke it, so the second copy is acknowledged without
 * starting a second turn.
 */
export class WakeLedger {
  readonly #woken = new Set<string>()

  shouldWake(ref: MessageRef): boolean {
    return !this.#woken.has(refKey(ref))
  }

  mark(ref: MessageRef): void {
    this.#woken.add(refKey(ref))
  }

  has(ref: MessageRef): boolean {
    return this.#woken.has(refKey(ref))
  }
}

export interface DrainResult {
  readonly woken: number
  readonly acknowledged: number
}

/** Wake each undelivered message once, then acknowledge it exactly once. */
export const drain = async (input: {
  readonly arrivals: ReadonlyArray<Arrival>
  readonly ledger: WakeLedger
  readonly wake: (arrival: Arrival) => Promise<void> | void
  readonly acknowledge: (ref: MessageRef) => Promise<void> | void
}): Promise<DrainResult> => {
  let woken = 0
  let acknowledged = 0
  for (const arrival of input.arrivals) {
    const ref = messageRefOf(arrival)
    if (ref === undefined) continue
    // An already acked message is history, even to a ledger that has never seen it.
    if (arrival.receipt?.state === "acked") continue
    if (!input.ledger.shouldWake(ref)) continue
    input.ledger.mark(ref)
    await input.wake(arrival)
    woken += 1
    await input.acknowledge(ref)
    acknowledged += 1
  }
  return { woken, acknowledged }
}

export interface BoardPage {
  readonly events: ReadonlyArray<Arrival>
  readonly throughSeq: number
}

/** One peer's mailbox, addressed by the endpoint its DID document advertised. */
export interface BoardClient {
  readonly did: string
  readonly who: () => Promise<ReadonlyArray<Peer>>
  readonly addPeer: (input: { readonly did: string; readonly url: string }) => Promise<Peer>
  readonly post: (input: {
    readonly did: string
    readonly envelope: unknown
    readonly leaseId?: string
    readonly generation?: number
  }) => Promise<TransportResponse>
  readonly read: (input: { readonly afterSeq?: number }) => Promise<BoardPage>
  readonly acknowledge: (ref: MessageRef) => Promise<TransportResponse>
}

const mailboxRoute = (url: string, route: string): string =>
  url.replace(/\/+$/, "") + "/xrpc/dev.autotelic.mailbox." + route

const pageOf = (value: unknown): BoardPage => {
  if (!isRecord(value) || !Array.isArray(value.events)) return { events: [], throughSeq: 0 }
  return {
    events: value.events as ReadonlyArray<Arrival>,
    throughSeq: typeof value.throughSeq === "number" ? value.throughSeq : 0,
  }
}

export const createBoardClient = (input: {
  readonly did: string
  readonly selfUrl: string
  readonly directory: PeerDirectory
  readonly transport: PeerTransport
  readonly leaseId?: string
  readonly generation?: number
}): BoardClient => ({
  did: input.did,
  who: () => input.directory.all(),
  addPeer: async ({ did, url }) => {
    const peer = await resolvePeer({ did, url, transport: input.transport })
    await input.directory.put(peer)
    return peer
  },
  post: async ({ did, envelope, leaseId, generation }) => {
    const peer = await input.directory.get(did)
    if (peer === undefined) throw new PeerError(did + " is not a known peer")
    const body: Record<string, unknown> = { actorDid: input.did, envelope }
    const fence = leaseId ?? input.leaseId
    const gen = generation ?? input.generation
    if (fence !== undefined) body.leaseId = fence
    if (gen !== undefined) body.generation = gen
    return await input.transport.post(mailboxRoute(peer.url, "send"), body)
  },
  read: async ({ afterSeq }) => {
    const query = "?recipientDid=" + encodeURIComponent(input.did) + "&afterSeq=" + (afterSeq ?? 0)
    const response = await input.transport.get(mailboxRoute(input.selfUrl, "list") + query)
    if (!response.ok) throw new PeerError("mailbox list answered HTTP " + response.status)
    return pageOf(response.json)
  },
  acknowledge: async (ref) => {
    if (input.leaseId === undefined || input.generation === undefined)
      throw new PeerError("acknowledging needs this session's lease")
    return await input.transport.post(mailboxRoute(input.selfUrl, "ack"), {
      message: ref,
      recipientDid: input.did,
      leaseId: input.leaseId,
      generation: input.generation,
    })
  },
})
