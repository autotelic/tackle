import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as Alchemy from "alchemy"
import * as Provider from "alchemy/Provider"
import { Data, Effect } from "effect"
import { conversationsDir } from "./config.ts"

/**
 * A conversation is a durable record, not a process.
 *
 * The kernel runs the session; this resource is the name, the role and the harness a session
 * belongs to, kept outside every governed tree. It is retained on destroy: the record is how a
 * conversation is found again after the bench that hosted it is gone.
 */

export interface ConversationProps {
  readonly id: string
  readonly workstream: string
  readonly role: "chief" | "worker"
  readonly harness: "pi" | "opencode"
}

export interface ConversationAttributes {
  readonly id: string
  readonly workstream: string
  readonly role: "chief" | "worker"
  readonly harness: "pi" | "opencode"
  readonly file: string
  readonly createdAt: string
}

export type ConversationResource = Alchemy.Resource<
  "Tackle.Conversation",
  ConversationProps,
  ConversationAttributes
>

export const Conversation = Alchemy.Resource<ConversationResource>("Tackle.Conversation", {
  defaultRemovalPolicy: "retain",
})

export class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly message: string
}> {}

export const conversationFile = (id: string, home?: string | undefined): string =>
  join(conversationsDir(home), id.replaceAll("/", "__") + ".json")

export interface Stored {
  readonly id: string
  readonly workstream: string
  readonly role: "chief" | "worker"
  readonly harness: "pi" | "opencode"
  readonly createdAt: string
}

export const readConversation = async (
  id: string,
  home?: string | undefined,
): Promise<Stored | undefined> => {
  const text = await readFile(conversationFile(id, home), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const value = JSON.parse(text) as unknown
    if (value === null || typeof value !== "object") return undefined
    const row = value as Record<string, unknown>
    if (
      typeof row["id"] === "string" &&
      typeof row["workstream"] === "string" &&
      (row["role"] === "chief" || row["role"] === "worker") &&
      (row["harness"] === "pi" || row["harness"] === "opencode") &&
      typeof row["createdAt"] === "string"
    )
      return row as unknown as Stored
    return undefined
  } catch {
    return undefined
  }
}

export const writeConversation = async (
  stored: Stored,
  home?: string | undefined,
): Promise<void> => {
  await mkdir(dirname(conversationFile(stored.id, home)), { recursive: true })
  await writeFile(conversationFile(stored.id, home), JSON.stringify(stored, null, 2) + "\n")
}

const attributesOf = (stored: Stored): ConversationAttributes => ({
  ...stored,
  file: conversationFile(stored.id),
})

const attempt = <A>(thunk: () => Promise<A>) =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) => new ConversationError({ message: String(cause) }),
  })

/** Decide what a reconcile does with an existing record. Pure, so the refusal is testable. */
export const planConversation = (
  existing: Stored | undefined,
  news: ConversationProps,
  now = new Date(),
): Effect.Effect<ConversationAttributes, ConversationError> =>
  Effect.gen(function* () {
    if (existing !== undefined) {
      if (existing.workstream !== news.workstream || existing.role !== news.role)
        return yield* Effect.fail(
          new ConversationError({
            message:
              "conversation " +
              news.id +
              " belongs to " +
              existing.workstream +
              "/" +
              existing.role +
              ", not " +
              news.workstream +
              "/" +
              news.role,
          }),
        )
      return attributesOf(existing)
    }
    return attributesOf({
      id: news.id,
      workstream: news.workstream,
      role: news.role,
      harness: news.harness,
      createdAt: now.toISOString(),
    })
  })

export const ConversationProvider = () =>
  Provider.effect(
    Conversation,
    Effect.gen(function* () {
      return {
        list: () => Effect.succeed([]),
        read: Effect.fn(function* ({ olds }: { readonly olds: ConversationProps }) {
          const stored = yield* attempt(() => readConversation(olds.id))
          return stored === undefined ? undefined : attributesOf(stored)
        }),
        reconcile: Effect.fn(function* ({ news }: { readonly news: ConversationProps }) {
          const existing = yield* attempt(() => readConversation(news.id))
          const planned = yield* planConversation(existing, news)
          if (existing === undefined) yield* attempt(() => writeConversation(planned))
          return planned
        }),
        delete: Effect.fn(function* ({
          id,
          output,
        }: {
          readonly id: string
          readonly output: ConversationAttributes
        }) {
          yield* Effect.logInfo(
            "Tackle.Conversation " + id + ": retained at " + output.file + "; delete is a no-op",
          )
        }),
      }
    }),
  )
