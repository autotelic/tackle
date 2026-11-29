/* oxlint-disable plumb/prefer-property-tests -- a frozen corpus read from Rat King's lexicons; the fixtures are the property. */
import { describe, expect, it } from "vitest"
import {
  ack,
  acquire,
  decodeAckRequest,
  decodeAttentionStatus,
  decodeIngestReply,
  decodeIngestRequest,
  decodeLeaseReply,
  decodeLeaseRequest,
  decodeListReply,
  decodeListRequest,
  decodeSendReply,
  decodeSendRequest,
  deliver,
  empty,
  list,
  RATKING,
  send,
} from "@autotelic/protocol"
import { loadJson } from "./fixture-support.ts"

/*
 * Conformance for the six Rat King procedures we speak. The fixtures are the bytes a
 * stranger would send; the decoders are our reader; the pure mailbox decisions are ours
 * and unchanged. Every record names itself by NSID — the suite fails if a version integer
 * ever replaces a name.
 */

const fixture = (name: string): unknown => loadJson(`fixtures/ratking/${name}.json`)

const NSID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+(\.[a-z][a-z0-9-]*)*$/
const NOW = Date.parse("2026-10-04T00:00:00.000Z")

const records = [
  "mailbox.send.input",
  "mailbox.send.output",
  "mailbox.list.input",
  "mailbox.list.output",
  "mailbox.ack.input",
  "mailbox.ack.output",
  "desk.ingest.input",
  "desk.ingest.output",
  "attention.status.input",
  "runtime.lease.input",
  "runtime.lease.output",
] as const

describe("the Rat King wire corpus", () => {
  it("names every record by NSID, never by a version integer", () => {
    for (const name of records) {
      const value = fixture(name) as { readonly $type?: unknown; readonly version?: unknown }
      expect(typeof value.$type, `${name} has no $type`).toBe("string")
      const [nsid = ""] = String(value.$type).split("#")
      expect(NSID.test(nsid), `${name}: ${nsid}`).toBe(true)
      // The only permitted `version` is the encrypted envelope's suite version, one level down.
      expect(value.version, `${name} carries a record version integer`).toBeUndefined()
    }
  })

  it("keeps every procedure NSID distinct", () => {
    const list = Object.values(RATKING)
    expect(new Set(list).size).toBe(list.length)
    for (const nsid of list) expect(NSID.test(nsid), nsid).toBe(true)
  })
})

describe("the procedures decode", () => {
  it("mailbox.send carries the envelope our admissions already accept", () => {
    const request = decodeSendRequest(fixture("mailbox.send.input"))
    expect(request).toBeDefined()
    if (request === undefined) return
    expect(request.$type).toBe(RATKING.send)
    const reply = decodeSendReply(fixture("mailbox.send.output"))
    expect(reply?.receipt.state).toBe("accepted")

    // The same bytes go through the pure decision; there is no parallel envelope.
    const state = empty()
    const admitted = send(state, request, request.envelope.aad.senderDid, NOW)
    expect(admitted.ok).toBe(true)
    if (admitted.ok) expect(admitted.value).toEqual(reply?.receipt)
  })

  it("mailbox.list pages the same events our pure list writes", () => {
    const request = decodeListRequest(fixture("mailbox.list.input"))
    expect(request).toBeDefined()
    const reply = decodeListReply(fixture("mailbox.list.output"))
    expect(reply).toBeDefined()
    if (request === undefined || reply === undefined) return
    expect(reply.events.map((event) => event.$type)).toEqual([
      "sh.mschf.ratking.defs#messageEvent",
      "sh.mschf.ratking.defs#receiptEvent",
    ])
    const own = decodeSendRequest(fixture("mailbox.send.input"))
    if (own === undefined) return
    const seeded = empty()
    if (!send(seeded, own, own.envelope.aad.senderDid, NOW).ok) throw new Error("seed")
    const page = list(seeded, request)
    expect(page.events.map((event) => event.$type)).toEqual(["sh.mschf.ratking.defs#receiptEvent"])
    expect(page.throughSeq).toBe(seeded.seq)
  })

  it("mailbox.ack acks the sequence the list carried", () => {
    const request = decodeAckRequest(fixture("mailbox.ack.input"))
    expect(request?.seqs).toEqual([1])
    const reply = decodeSendReply(fixture("mailbox.ack.output"))
    expect(reply?.receipt.state).toBe("acked")
    if (request === undefined || reply === undefined) return

    const sendRequest = decodeSendRequest(fixture("mailbox.send.input"))
    if (sendRequest === undefined) return
    const state = empty()
    const sender = sendRequest.envelope.aad.senderDid
    if (!send(state, sendRequest, sender, NOW).ok) throw new Error("send")
    const lease = acquire(
      state,
      {
        did: request.recipientDid,
        harness: { $type: "sh.mschf.ratking.runtime.lease#pi", sessionId: "s" },
        expiresAt: new Date(NOW + 60_000).toISOString(),
      },
      NOW,
    )
    if (!lease.ok) throw new Error("lease")
    const message = reply.receipt.message
    const delivered = deliver(
      state,
      {
        message,
        recipientDid: request.recipientDid,
        leaseId: lease.value.leaseId,
        generation: lease.value.generation,
      },
      NOW,
    )
    expect(delivered.ok).toBe(true)
    const acked = ack(
      state,
      {
        message,
        recipientDid: request.recipientDid,
        leaseId: lease.value.leaseId,
        generation: lease.value.generation,
      },
      NOW,
    )
    expect(acked.ok && acked.value.state).toBe("acked")
  })

  it("desk.ingest distinguishes replay from first store", () => {
    const request = decodeIngestRequest(fixture("desk.ingest.input"))
    expect(request?.item.uri).toContain("#")
    const reply = decodeIngestReply(fixture("desk.ingest.output"))
    expect(reply).toEqual({
      $type: "sh.mschf.ratking.desk.ingest#output",
      seq: 3,
      stored: false,
    })
  })

  it("attention.status is a presence heartbeat", () => {
    const status = decodeAttentionStatus(fixture("attention.status.input"))
    expect(status).toEqual({
      $type: RATKING.attention,
      host: "bench.local",
      actor: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      ttl: 60,
    })
  })

  it("runtime.lease returns the lease our pure acquire would mint", () => {
    const request = decodeLeaseRequest(fixture("runtime.lease.input"))
    const reply = decodeLeaseReply(fixture("runtime.lease.output"))
    expect(request).toBeDefined()
    expect(reply?.lease.generation).toBe(1)
    if (request === undefined || reply === undefined) return
    const state = empty()
    const minted = acquire(
      state,
      { did: request.did, harness: request.harness, expiresAt: request.expiresAt },
      NOW,
    )
    expect(minted.ok).toBe(true)
    if (minted.ok) {
      expect(minted.value.did).toBe(reply.lease.did)
      expect(minted.value.harness).toEqual(reply.lease.harness)
    }
  })
})

describe("the decoders refuse junk at the boundary", () => {
  it("returns undefined rather than throwing", () => {
    for (const decoder of [
      decodeSendRequest,
      decodeSendReply,
      decodeListRequest,
      decodeListReply,
      decodeAckRequest,
      decodeIngestRequest,
      decodeIngestReply,
      decodeAttentionStatus,
      decodeLeaseRequest,
      decodeLeaseReply,
    ]) {
      for (const junk of [null, undefined, 1, "x", [], {}, { $type: 1 }]) {
        expect(decoder(junk)).toBeUndefined()
      }
    }
  })

  it("refuses a send whose envelope is not encrypted", () => {
    const value = fixture("mailbox.send.input") as Record<string, unknown>
    expect(decodeSendRequest({ ...value, envelope: { text: "plain" } })).toBeUndefined()
  })
})
