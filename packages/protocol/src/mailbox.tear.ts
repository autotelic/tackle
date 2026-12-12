/* oxlint-disable plumb/require-safety-comment-for-type-assertion, plumb/no-reinterpret-cast -- tear types a model reply as unknown; the host's declared Reply is Result<Receipt>. */
/*
 * The mailbox's delivery state machine, driven as sequences rather than examples.
 *
 * `mailbox.ts` is the protocol seam's one piece of history: a message moves accepted →
 * delivered → acked, a replay must not move it, and a conflicting replay must not overwrite
 * it. The wire fixtures pin one send, one deliver and one ack in that order; they cannot
 * reach deliver-after-ack, ack-before-deliver, or a second send of the same id, which is
 * where an eager `state` write shows up.
 *
 * The model is deliberately not a second implementation. It records only what the real
 * replies said — the state each receipt carried and the sequence it carried — and `check`
 * compares that against a snapshot of the same store. A wrong receipt fails in `reply`; a
 * store that disagrees with its own receipts fails in `check`.
 *
 * What it deliberately leaves out: leases. A delivery here runs without a live lease, which
 * the fence permits and which keeps the target one state machine rather than two. Fencing
 * has its own example in `mailbox-wire.test.ts`.
 */
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import {
  ack,
  deliver,
  empty,
  send,
  type DeliveryState,
  type Envelope,
  type MailboxState,
  type Receipt,
  type Result,
} from "./mailbox.ts"

const IDS = ["m0", "m1"] as const
type Id = (typeof IDS)[number]

const SENDER = "did:plc:sender"
const RECIPIENT = "did:plc:recipient"
const NOW = Date.parse("2026-01-01T00:00:00.000Z")

const envelopeOf = (id: Id, variant: "a" | "b"): Envelope => ({
  version: 1,
  suite: { kemId: 16, kdfId: 1, aeadId: 1 },
  enc: { $bytes: "enc-" + variant },
  ciphertext: { $bytes: "ciphertext-" + id + "-" + variant },
  aad: {
    senderDid: SENDER,
    recipientDid: RECIPIENT,
    messageId: id,
    recipientKeyId: "key-1",
    expiresAt: "2026-02-01T00:00:00.000Z",
  },
})

type Variant = "a" | "b"

type Act =
  | { readonly op: "send"; readonly id: Id; readonly variant: Variant }
  | { readonly op: "deliver"; readonly id: Id }
  | { readonly op: "ack"; readonly id: Id }

interface Snap {
  readonly seq: number
  readonly rows: ReadonlyArray<{
    readonly id: string
    readonly state: DeliveryState
    readonly seq: number
  }>
}

const mailbox = host<MailboxState, Act, Result<Receipt>, Snap>({
  open: () => empty(),
  act(state, action) {
    switch (action.op) {
      case "send":
        return send(state, { envelope: envelopeOf(action.id, action.variant) }, SENDER, NOW)
      case "deliver":
        return deliver(
          state,
          {
            message: { senderDid: SENDER, messageId: action.id },
            recipientDid: RECIPIENT,
            leaseId: "no-lease",
            generation: 1,
          },
          NOW,
        )
      case "ack":
        return ack(
          state,
          {
            message: { senderDid: SENDER, messageId: action.id },
            recipientDid: RECIPIENT,
            leaseId: "no-lease",
            generation: 1,
          },
          NOW,
        )
    }
  },
  observe(state) {
    const rows = [...state.messages.values()]
      .map((stored) => ({
        id: stored.receipt.message.messageId,
        state: stored.state,
        seq: stored.receipt.seq,
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
    return { seq: state.seq, rows }
  },
})

type Status = DeliveryState | "absent"

interface Live {
  readonly status: Record<Id, Status>
  readonly variant: Record<Id, Variant | undefined>
  readonly seqById: Record<Id, number>
  /** The highest sequence any successful reply reported; the store's `seq` must equal it. */
  seq: number
}

const absent = (): Status => "absent"

/** Update the model from a receipt the real store issued. */
const record = (live: Live, action: Act, receipt: Receipt, variant: Variant | undefined): void => {
  const previous = live.status[action.id]
  if (action.op === "send") {
    if (previous === "absent") {
      expect(receipt.state, "first-send-is-accepted").toEqual("accepted")
      live.status[action.id] = "accepted"
      live.variant[action.id] = variant
    } else {
      expect(variant, "a-replay-carries-its-original-bytes").toEqual(live.variant[action.id])
      expect(receipt.state, "a-replay-keeps-the-delivery-state").toEqual(previous)
    }
  } else if (action.op === "deliver") {
    if (previous === "accepted") {
      expect(receipt.state, "deliver-advances-an-accepted-message").toEqual("delivered")
      live.status[action.id] = "delivered"
    } else {
      expect(receipt.state, "deliver-is-idempotent-after-delivery").toEqual("delivered")
      expect(previous, "deliver-only-succeeds-from-accepted-or-delivered").toEqual("delivered")
    }
  } else {
    if (previous === "delivered") {
      expect(receipt.state, "ack-advances-a-delivered-message").toEqual("acked")
      live.status[action.id] = "acked"
    } else {
      expect(receipt.state, "ack-is-idempotent-after-ack").toEqual("acked")
      expect(previous, "ack-only-succeeds-from-delivered-or-acked").toEqual("acked")
    }
  }
  live.seqById[action.id] = receipt.seq
  live.seq = Math.max(live.seq, receipt.seq)
}

const refused = (live: Live, action: Act, result: Result<Receipt>): void => {
  assert(!result.ok, "the-operation-is-refused")
  const tag = result.error._tag
  if (action.op === "send") {
    assert(live.status[action.id] !== "absent", "a-send-only-conflicts-with-an-existing-message")
    assert(
      live.variant[action.id] !== action.variant,
      "a-send-only-conflicts-when-the-bytes-differ",
    )
    expect(tag, "a-conflicting-send-is-refused").toEqual("Conflict")
    return
  }
  if (live.status[action.id] === "absent") {
    expect(tag, "an-absent-message-is-not-found").toEqual("MessageNotFound")
    return
  }
  expect(tag, "a-backwards-transition-is-refused").toEqual("InvalidTransition")
}

export default test<Act, Live, { mailbox: typeof mailbox }>({
  id: "mailbox-delivery",
  description:
    "a message only advances accepted → delivered → acked, and a replay never moves the sequence",
  maxSteps: 12,
  hosts: { mailbox },
  state: (): Live => ({
    status: { m0: absent(), m1: absent() },
    variant: { m0: undefined, m1: undefined },
    seqById: { m0: 0, m1: 0 },
    seq: 0,
  }),
  choices(): Choice<Act>[] {
    return IDS.flatMap((id) => [
      choice<Act>({ op: "send", id, variant: "a" }, 3),
      choice<Act>({ op: "send", id, variant: "b" }, 1),
      choice<Act>({ op: "deliver", id }, 2),
      choice<Act>({ op: "ack", id }, 2),
    ])
  },
  act(w, action) {
    w.hosts.mailbox.send(action)
  },
  reply(w, sent, reply) {
    const action = sent.action
    const result = reply as Result<Receipt>
    if (result.ok) {
      record(w.state, action, result.value, action.op === "send" ? action.variant : undefined)
    } else {
      refused(w.state, action, result)
    }
  },
  check(w) {
    const rows = new Map(w.snapshots.mailbox.rows.map((row) => [row.id, row]))
    const present = IDS.filter((id) => w.state.status[id] !== "absent")
    expect(rows.size, "one-row-per-message").toEqual(present.length)
    for (const id of IDS) {
      const expected = w.state.status[id]
      const row = rows.get(id)
      if (expected === "absent") {
        assert(row === undefined, "an-unsent-message-has-no-row", id + " has a row")
        continue
      }
      assert(row !== undefined, "a-sent-message-keeps-its-row", id + " lost its row")
      expect(row.state, "the-row-carries-the-receipts-state").toEqual(expected)
      expect(row.seq, "the-row-carries-the-receipts-sequence").toEqual(w.state.seqById[id])
    }
    expect(w.snapshots.mailbox.seq, "the-store-sequence-is-the-highest-issued").toEqual(w.state.seq)
  },
})
