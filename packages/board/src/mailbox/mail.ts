import { contentCid, type DagValue } from "./records.ts"

/*
 * Mail as an atproto-style record, not a versioned wire object.
 *
 * The topic is a record of its own, so two conversations never share a namespace by accident.
 * Mail is content-addressed: the CID is the idempotency key, and a replay (same CID) is not a
 * second letter. The encrypted envelope keeps its AAD exactly as it was — a topic belongs to the
 * record, not to the bytes the recipient authenticates.
 */

export const TOPIC_NSID = "dev.autotelic.board.topic"
export const MAIL_NSID = "dev.autotelic.board.mail"

/** The one topic lexicon: a name and the sentence that says what belongs in it. */
export const topicLexicon = {
  lexicon: 1,
  id: TOPIC_NSID,
  defs: {
    main: {
      type: "record",
      key: "any",
      description: "A named conversation. Mail points at this name, never at a version.",
      record: {
        type: "object",
        required: ["name", "description"],
        properties: {
          name: { type: "string", maxLength: 64 },
          description: { type: "string", maxLength: 2000 },
        },
      },
    },
  },
} as const

export const mailLexicon = {
  lexicon: 1,
  id: MAIL_NSID,
  defs: {
    main: {
      type: "record",
      key: "any",
      description: "One letter in a topic, identified by the CID of this record.",
      record: {
        type: "object",
        required: ["topic", "body", "sentAt"],
        properties: {
          topic: { type: "string", maxLength: 64 },
          replyTo: { type: "string", format: "cid" },
          body: { type: "string", maxLength: 100_000 },
          sentAt: { type: "string", format: "datetime" },
        },
      },
    },
  },
} as const

export interface Topic {
  readonly $type: typeof TOPIC_NSID
  readonly name: string
  readonly description: string
}

export interface MailRecord {
  readonly $type: typeof MAIL_NSID
  readonly topic: string
  readonly replyTo?: string
  readonly body: string
  readonly sentAt: string
}

export interface StoredMail {
  readonly cid: string
  readonly seq: number
  readonly record: MailRecord
}

export interface MailEvent {
  readonly $type: "dev.autotelic.board.mail#event"
  readonly seq: number
  readonly cid: string
  readonly record: MailRecord
}

export interface MailState {
  readonly entries: Array<StoredMail>
  readonly byCid: Map<string, StoredMail>
  seq: number
}

export interface MailPage {
  readonly events: ReadonlyArray<MailEvent>
  readonly throughSeq: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === "string"

const canonical = (record: MailRecord): DagValue => {
  const value: Record<string, DagValue> = {
    $type: record.$type,
    topic: record.topic,
    body: record.body,
    sentAt: record.sentAt,
  }
  // Omit an absent field rather than encoding `undefined`: DAG-CBOR has no such value.
  if (record.replyTo !== undefined) value.replyTo = record.replyTo
  return value
}

/** The content CID: same record bytes, same id, on every host. */
export const mailCid = (record: MailRecord): string => contentCid(canonical(record))

export const decodeTopic = (value: unknown): Topic | undefined => {
  if (!isRecord(value) || value.$type !== TOPIC_NSID) return undefined
  if (!isString(value.name) || value.name.length === 0 || !isString(value.description))
    return undefined
  return { $type: TOPIC_NSID, name: value.name, description: value.description }
}

export const decodeMail = (value: unknown): MailRecord | undefined => {
  if (!isRecord(value) || value.$type !== MAIL_NSID) return undefined
  if (!isString(value.topic) || value.topic.length === 0) return undefined
  if (!isString(value.body)) return undefined
  if (!isString(value.sentAt)) return undefined
  if (value.replyTo !== undefined && !isString(value.replyTo)) return undefined
  const record: MailRecord = {
    $type: MAIL_NSID,
    topic: value.topic,
    body: value.body,
    sentAt: value.sentAt,
  }
  return value.replyTo === undefined ? record : { ...record, replyTo: value.replyTo }
}

export const emptyMail = (): MailState => ({ entries: [], byCid: new Map(), seq: 0 })

export interface AdmitResult {
  readonly mail: StoredMail
  readonly stored: boolean
}

/**
 * Admit a record idempotently on its CID. A replay returns the stored row with `stored: false`;
 * it does not append a second event and does not move the cursor.
 */
export const admitMail = (state: MailState, value: unknown): AdmitResult | undefined => {
  const record = decodeMail(value)
  if (record === undefined) return undefined
  const cid = mailCid(record)
  const existing = state.byCid.get(cid)
  if (existing !== undefined) return { mail: existing, stored: false }
  state.seq += 1
  const mail: StoredMail = { cid, seq: state.seq, record }
  state.entries.push(mail)
  state.byCid.set(cid, mail)
  return { mail, stored: true }
}

/** One page of a topic after a sequence cursor; the cursor is a sequence, never a timestamp. */
export const listByTopic = (
  state: MailState,
  input: { readonly topic: string; readonly afterSeq: number; readonly limit?: number },
): MailPage => {
  const matching = state.entries
    .filter((entry) => entry.record.topic === input.topic && entry.seq > input.afterSeq)
    .sort((left, right) => left.seq - right.seq)
  const limit = input.limit ?? 50
  const events = matching.slice(0, limit).map((entry): MailEvent => ({
    $type: "dev.autotelic.board.mail#event",
    seq: entry.seq,
    cid: entry.cid,
    record: entry.record,
  }))
  return { events, throughSeq: state.seq }
}

/** The snapshot shape for the event store; maps become arrays so it can be a file. */
export interface MailSnapshot {
  readonly entries: ReadonlyArray<StoredMail>
  readonly seq: number
}

export const decodeMailSnapshot = (value: unknown): MailSnapshot | undefined => {
  if (!isRecord(value) || typeof value.seq !== "number" || !Number.isFinite(value.seq))
    return undefined
  if (!Array.isArray(value.entries)) return undefined
  const entries: Array<StoredMail> = []
  for (const entry of value.entries) {
    if (!isRecord(entry) || !isString(entry.cid) || typeof entry.seq !== "number") return undefined
    const record = decodeMail(entry.record)
    if (record === undefined) return undefined
    if (mailCid(record) !== entry.cid) return undefined
    entries.push({ cid: entry.cid, seq: entry.seq, record })
  }
  return { entries, seq: value.seq }
}

export const mailSnapshot = (state: MailState): MailSnapshot => ({
  entries: state.entries,
  seq: state.seq,
})

export const fromMailSnapshot = (snapshot: MailSnapshot): MailState => {
  const state = emptyMail()
  state.seq = snapshot.seq
  for (const entry of snapshot.entries) {
    state.entries.push(entry)
    state.byCid.set(entry.cid, entry)
  }
  return state
}
