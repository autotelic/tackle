import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createBoardClient,
  drain,
  memoryPeerDirectory,
  peerFromDocument,
  resolvePeer,
  sessionIdentity,
  WakeLedger,
  type PeerTransport,
  type TransportResponse,
} from "../src/mailbox/peer.ts"
import { didKeyFromEd25519 } from "../src/mailbox/did.ts"

const ok = (json: unknown): TransportResponse => ({ ok: true, status: 200, json })
const notFound: TransportResponse = { ok: false, status: 404, json: undefined }

/** A transport that records what was asked for and returns canned documents and pages. */
const fakeTransport = (input: {
  readonly documents?: Record<string, unknown>
  readonly pages?: Record<string, unknown>
  readonly posts?: Array<{ readonly url: string; readonly body: unknown }>
}): PeerTransport => ({
  fetchDocument: async (url) =>
    input.documents?.[url] === undefined ? notFound : ok(input.documents[url]),
  get: async (url) => (input.pages?.[url] === undefined ? notFound : ok(input.pages[url])),
  post: async (url, body) => {
    input.posts?.push({ url, body })
    return ok({ ok: true })
  },
})

describe("peer documents", () => {
  it("reads a board service endpoint, not a peers file", async () => {
    const transport = fakeTransport({
      documents: {
        "https://peer.example/did.json": {
          id: "did:web:peer.example",
          service: [
            {
              type: "AutotelicBoardMailbox",
              serviceEndpoint: "https://peer.example/mailbox",
            },
          ],
        },
      },
    })
    const peer = await resolvePeer({
      did: "did:web:peer.example",
      url: "https://peer.example/did.json",
      transport,
    })
    expect(peer).toEqual({ did: "did:web:peer.example", url: "https://peer.example/mailbox" })
  })

  it("falls back to an alsoKnownAs URL when the document serves no service", () => {
    const peer = peerFromDocument("did:web:peer.example", {
      id: "did:web:peer.example",
      alsoKnownAs: ["https://peer.example/board/"],
    })
    expect(peer.url).toBe("https://peer.example/board")
  })

  it("refuses a document that names another DID", () => {
    expect(() =>
      peerFromDocument("did:web:peer.example", {
        id: "did:web:other.example",
        service: [{ serviceEndpoint: "https://other.example" }],
      }),
    ).toThrow(/other\.example/)
  })

  it("adds a peer by resolving its document and remembers the DID", async () => {
    const directory = memoryPeerDirectory()
    const transport = fakeTransport({
      documents: {
        "https://peer.example/did.json": {
          id: "did:web:peer.example",
          service: [{ type: "BoardMailbox", serviceEndpoint: "https://peer.example/mailbox" }],
        },
      },
    })
    const client = createBoardClient({
      did: "did:key:zself",
      selfUrl: "http://127.0.0.1:4781",
      directory,
      transport,
    })
    const peer = await client.addPeer({
      did: "did:web:peer.example",
      url: "https://peer.example/did.json",
    })
    expect(peer.url).toBe("https://peer.example/mailbox")
    expect(await directory.get("did:web:peer.example")).toEqual(peer)
    expect(await client.who()).toEqual([peer])
  })

  it("posts to the endpoint the DID document advertised", async () => {
    const posts: Array<{ url: string; body: unknown }> = []
    const directory = memoryPeerDirectory([
      { did: "did:web:peer.example", url: "https://peer.example/mailbox" },
    ])
    const transport = fakeTransport({ posts })
    const client = createBoardClient({
      did: "did:key:zself",
      selfUrl: "http://127.0.0.1:4781",
      directory,
      transport,
    })
    await client.post({ did: "did:web:peer.example", envelope: { version: 1 } })
    expect(posts[0]?.url).toBe("https://peer.example/mailbox/xrpc/dev.autotelic.mailbox.send")
  })
})

describe("wake once", () => {
  const arrival = (messageId: string, state = "delivered") => ({
    receipt: {
      message: { senderDid: "did:web:peer.example", messageId },
      state,
    },
  })

  it("wakes on the first delivery and not on the duplicate", async () => {
    const wakes: Array<string> = []
    const acks: Array<string> = []
    const ledger = new WakeLedger()
    const result = await drain({
      arrivals: [arrival("m1"), arrival("m1")],
      ledger,
      wake: (item) => {
        wakes.push(item.receipt?.message?.messageId ?? "")
      },
      acknowledge: (ref) => {
        acks.push(ref.messageId)
      },
    })
    expect(wakes).toEqual(["m1"])
    expect(acks).toEqual(["m1"])
    expect(result).toEqual({ woken: 1, acknowledged: 1 })
  })

  it("does not wake for a message the mailbox already acked", async () => {
    const wakes: Array<string> = []
    const result = await drain({
      arrivals: [arrival("m1", "acked")],
      ledger: new WakeLedger(),
      wake: () => {
        wakes.push("woke")
      },
      acknowledge: () => undefined,
    })
    expect(wakes).toEqual([])
    expect(result.woken).toBe(0)
  })
})

describe("session identity", () => {
  let home: string | undefined
  afterEach(async () => {
    if (home !== undefined) await rm(home, { recursive: true, force: true })
    home = undefined
  })

  it("keeps one DID for one executor lease across restarts", async () => {
    home = await mkdtemp(join(tmpdir(), "board-peer-"))
    const first = await sessionIdentity({ home, workstream: "tackle-board/board" })
    const second = await sessionIdentity({ home, workstream: "tackle-board/board" })
    expect(first.did).toBe(second.did)
    expect(first.did.startsWith("did:key:z")).toBe(true)
    expect(didKeyFromEd25519(new Uint8Array(32))).not.toBe(first.did)
  })
})
