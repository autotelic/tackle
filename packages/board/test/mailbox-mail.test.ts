import { expect, test } from "vitest"
import { startMailboxService } from "../src/mailbox/service.ts"
import {
  admitMail,
  decodeTopic,
  emptyMail,
  listByTopic,
  mailCid,
  MAIL_NSID,
  TOPIC_NSID,
  topicLexicon,
  type MailRecord,
} from "../src/mailbox/mail.ts"
import { testClock } from "./clock.ts"

const clock = testClock()

const letter = (overrides: Partial<MailRecord> = {}): MailRecord => ({
  $type: MAIL_NSID,
  topic: "review",
  body: "please read the baseline",
  sentAt: clock.iso(),
  ...overrides,
})

test("the topic lexicon names one record and carries no version integer", () => {
  expect(topicLexicon.id).toBe(TOPIC_NSID)
  const topic = decodeTopic({
    $type: TOPIC_NSID,
    name: "review",
    description: "Review requests and their answers.",
  })
  expect(topic).toEqual({
    $type: TOPIC_NSID,
    name: "review",
    description: "Review requests and their answers.",
  })
  expect(decodeTopic({ $type: TOPIC_NSID, name: "review" })).toBeUndefined()
  expect(JSON.stringify(topicLexicon)).not.toContain('"version"')
})

test("the same CID lands once", () => {
  const state = emptyMail()
  const first = admitMail(state, letter())
  const replay = admitMail(state, letter())
  expect(first?.stored).toBe(true)
  expect(replay?.stored).toBe(false)
  expect(replay?.mail.seq).toBe(first?.mail.seq)
  expect(state.entries).toHaveLength(1)
  expect(state.seq).toBe(1)
})

test("a reply is a different record with a different CID", () => {
  const original = letter()
  const reply = letter({ replyTo: mailCid(original), body: "done" })
  expect(mailCid(reply)).not.toBe(mailCid(original))
})

test("two topics do not mix, and a cursor replays exactly", () => {
  const state = emptyMail()
  admitMail(state, letter({ topic: "review", body: "one" }))
  admitMail(state, letter({ topic: "build", body: "two" }))
  admitMail(state, letter({ topic: "review", body: "three" }))

  const first = listByTopic(state, { topic: "review", afterSeq: 0 })
  expect(first.events.map((event) => event.record.body)).toEqual(["one", "three"])
  expect(first.throughSeq).toBe(3)

  // Same cursor, same page: a replay is not a second event and not a changed offset.
  expect(listByTopic(state, { topic: "review", afterSeq: 0 })).toEqual(first)

  const afterOne = listByTopic(state, { topic: "review", afterSeq: first.events[0]!.seq })
  expect(afterOne.events.map((event) => event.record.body)).toEqual(["three"])

  const exhausted = listByTopic(state, { topic: "review", afterSeq: first.events.at(-1)!.seq })
  expect(exhausted.events).toEqual([])
})

test("the live mailbox admits a mail record, drops the replay, and lists by topic", async () => {
  const service = await startMailboxService({ host: "127.0.0.1", port: 0 })
  try {
    const send = async (record: unknown) => {
      const response = await fetch(service.url + "/xrpc/dev.autotelic.mailbox.send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ record }),
      })
      return { status: response.status, body: await response.json() }
    }

    const sent = await send(letter())
    expect(sent.status).toBe(200)
    expect(sent.body).toMatchObject({ ok: true, value: { stored: true } })

    const replay = await send(letter())
    expect(replay.body).toMatchObject({ ok: true, value: { stored: false } })

    await send(letter({ topic: "build", body: "not this topic" }))

    const listed = await fetch(
      service.url +
        "/xrpc/dev.autotelic.mailbox.list?recipientDid=did%3Aplc%3Abbbb&topic=review&afterSeq=0",
    )
    const page = (await listed.json()) as {
      events: ReadonlyArray<{ cid: string; record: MailRecord }>
      throughSeq: number
    }
    expect(page.events).toHaveLength(1)
    expect(page.events[0]!.cid).toBe(mailCid(letter()))
    expect(page.events[0]!.record.topic).toBe("review")
    expect(page.throughSeq).toBe(2)
  } finally {
    await service.close()
  }
}, 20_000)
