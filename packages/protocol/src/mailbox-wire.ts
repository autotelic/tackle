/*
 * The six Rat King procedures we speak, as wire shapes and pure decoders.
 *
 * `mailbox.ts` owns the state machine; this module owns only the bytes crossing the XRPC
 * boundary, so the two cannot drift. Every record names itself by NSID (`$type`), never by
 * a version integer — a breaking change is a new NSID, which is Rat King's rule and ours.
 *
 * Shapes read from `docs/at-seam.md` §3.3 and the lexicons it cites. Nothing here invents
 * an envelope: `mailbox.send` carries the same `Envelope` the pure decisions admit.
 */

import {
  isEncryptedEnvelope,
  isLease,
  isReceipt,
  type Envelope,
  type Harness,
  type Lease,
  type Receipt,
} from "./mailbox.ts"

/** The procedure NSIDs, one name each. A new shape gets a new NSID. */
export const RATKING = {
  send: "sh.mschf.ratking.mailbox.send",
  list: "sh.mschf.ratking.mailbox.list",
  ack: "sh.mschf.ratking.mailbox.ack",
  ingest: "sh.mschf.ratking.desk.ingest",
  attention: "sh.mschf.ratking.attention.status",
  lease: "sh.mschf.ratking.runtime.lease",
} as const

export type RatkingNsid = (typeof RATKING)[keyof typeof RATKING]

/** The list reply's two event variants: a whole message, or a receipt advancing one. */
export const MESSAGE_EVENT = "sh.mschf.ratking.defs#messageEvent"
export const RECEIPT_EVENT = "sh.mschf.ratking.defs#receiptEvent"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === "string"
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

const isHarness = (value: unknown): value is Harness =>
  isRecord(value) &&
  isString(value.$type) &&
  (value.sessionId === undefined || isString(value.sessionId)) &&
  (value.paneId === undefined || isString(value.paneId)) &&
  (value.executionId === undefined || isString(value.executionId))

export interface SendRequest {
  readonly $type: typeof RATKING.send
  readonly envelope: Envelope
  readonly leaseId?: string | undefined
  readonly generation?: number | undefined
}

export const decodeSendRequest = (value: unknown): SendRequest | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.send) return undefined
  if (!isEncryptedEnvelope(value.envelope)) return undefined
  if (value.leaseId !== undefined && !isString(value.leaseId)) return undefined
  if (value.generation !== undefined && !isNumber(value.generation)) return undefined
  return {
    $type: RATKING.send,
    envelope: value.envelope,
    leaseId: value.leaseId as string | undefined,
    generation: value.generation as number | undefined,
  }
}

export interface SendReply {
  readonly $type: string
  readonly receipt: Receipt
}

export const decodeSendReply = (value: unknown): SendReply | undefined => {
  if (!isRecord(value) || !isString(value.$type) || !isReceipt(value.receipt)) return undefined
  return { $type: value.$type, receipt: value.receipt }
}

export interface ListRequest {
  readonly $type: typeof RATKING.list
  readonly recipientDid: string
  readonly afterSeq: number
  readonly limit?: number | undefined
}

export const decodeListRequest = (value: unknown): ListRequest | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.list) return undefined
  if (!isString(value.recipientDid) || !isNumber(value.afterSeq)) return undefined
  if (value.limit !== undefined && !isNumber(value.limit)) return undefined
  return {
    $type: RATKING.list,
    recipientDid: value.recipientDid,
    afterSeq: value.afterSeq,
    limit: value.limit as number | undefined,
  }
}

export type MailboxEvent =
  | {
      readonly $type: typeof MESSAGE_EVENT
      readonly seq: number
      readonly envelope: Envelope
      readonly receipt: Receipt
    }
  | { readonly $type: typeof RECEIPT_EVENT; readonly seq: number; readonly receipt: Receipt }

const isEvent = (value: unknown): value is MailboxEvent => {
  if (!isRecord(value) || !isNumber(value.seq) || !isReceipt(value.receipt)) return false
  if (value.$type === RECEIPT_EVENT) return true
  return value.$type === MESSAGE_EVENT && isEncryptedEnvelope(value.envelope)
}

export interface ListReply {
  readonly $type: string
  readonly events: ReadonlyArray<MailboxEvent>
  readonly throughSeq: number
}

export const decodeListReply = (value: unknown): ListReply | undefined => {
  if (!isRecord(value) || !isString(value.$type)) return undefined
  if (!isNumber(value.throughSeq) || !Array.isArray(value.events)) return undefined
  if (!value.events.every(isEvent)) return undefined
  return { $type: value.$type, events: value.events, throughSeq: value.throughSeq }
}

/** Rat King acks by sequence; the fence travels with the call. */
export interface AckRequest {
  readonly $type: typeof RATKING.ack
  readonly recipientDid: string
  readonly leaseId: string
  readonly generation: number
  readonly seqs: ReadonlyArray<number>
}

export const decodeAckRequest = (value: unknown): AckRequest | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.ack) return undefined
  if (
    !isString(value.recipientDid) ||
    !isString(value.leaseId) ||
    !isNumber(value.generation) ||
    !Array.isArray(value.seqs) ||
    !value.seqs.every(isNumber)
  )
    return undefined
  return {
    $type: RATKING.ack,
    recipientDid: value.recipientDid,
    leaseId: value.leaseId,
    generation: value.generation,
    seqs: value.seqs,
  }
}

/** The last receipt the ack produced, for the caller to compare with its own log. */
export const decodeAckReply = decodeSendReply

/** Ingest is idempotent on `(uri, cid)`: replay returns the stored seq, `stored: false`. */
export interface IngestRequest {
  readonly $type: typeof RATKING.ingest
  readonly desk: string
  readonly item: { readonly uri: string; readonly cid: string }
}

export const decodeIngestRequest = (value: unknown): IngestRequest | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.ingest) return undefined
  const item = value.item
  if (!isString(value.desk) || !isRecord(item) || !isString(item.uri) || !isString(item.cid))
    return undefined
  return { $type: RATKING.ingest, desk: value.desk, item: { uri: item.uri, cid: item.cid } }
}

export interface IngestReply {
  readonly $type: string
  readonly seq: number
  readonly stored: boolean
}

export const decodeIngestReply = (value: unknown): IngestReply | undefined => {
  if (!isRecord(value) || !isString(value.$type)) return undefined
  if (!isNumber(value.seq) || typeof value.stored !== "boolean") return undefined
  return { $type: value.$type, seq: value.seq, stored: value.stored }
}

/** Presence is a heartbeat: a host, an actor and a ttl, clamped by the reader. */
export interface AttentionStatus {
  readonly $type: typeof RATKING.attention
  readonly host: string
  readonly actor: string
  readonly ttl: number
}

export const decodeAttentionStatus = (value: unknown): AttentionStatus | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.attention) return undefined
  if (!isString(value.host) || !isString(value.actor) || !isNumber(value.ttl)) return undefined
  return { $type: RATKING.attention, host: value.host, actor: value.actor, ttl: value.ttl }
}

export interface LeaseRequest {
  readonly $type: typeof RATKING.lease
  readonly did: string
  readonly harness: Harness
  readonly expiresAt: string
  readonly leaseId?: string | undefined
  readonly generation?: number | undefined
}

export const decodeLeaseRequest = (value: unknown): LeaseRequest | undefined => {
  if (!isRecord(value) || value.$type !== RATKING.lease) return undefined
  if (!isString(value.did) || !isHarness(value.harness) || !isString(value.expiresAt))
    return undefined
  if (value.leaseId !== undefined && !isString(value.leaseId)) return undefined
  if (value.generation !== undefined && !isNumber(value.generation)) return undefined
  return {
    $type: RATKING.lease,
    did: value.did,
    harness: value.harness,
    expiresAt: value.expiresAt,
    leaseId: value.leaseId as string | undefined,
    generation: value.generation as number | undefined,
  }
}

export interface LeaseReply {
  readonly $type: string
  readonly lease: Lease
}

export const decodeLeaseReply = (value: unknown): LeaseReply | undefined => {
  if (!isRecord(value) || !isString(value.$type) || !isLease(value.lease)) return undefined
  return { $type: value.$type, lease: value.lease }
}
