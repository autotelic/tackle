import { hostFn, openConversation, type ConversationSession } from "@autotelic/stack"
import { readWorkstream } from "./store.ts"

/**
 * A workstream's conversation, opened on the host.
 *
 * The session's whole capability surface is this module's globals: the workstream record today,
 * the desk/fleet/mailbox tools as they are added. The bench is not involved; the conversation is
 * kilobytes and survives it.
 */
export type WorkstreamConversation =
  | { readonly ok: true; readonly session: ConversationSession }
  | { readonly ok: false; readonly reason: string }

export const openWorkstreamConversation = async (input: {
  readonly id: string
  readonly home?: string | undefined
  /** The generation the snapshot must belong to; defaults to the workstream's head. */
  readonly generation?: string | undefined
}): Promise<WorkstreamConversation> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined) return { ok: false, reason: "UnknownWorkstream: " + input.id }
  const globals = () => ({
    workstream: hostFn(() => ({
      id: record.id,
      phase: record.phase,
      repo: record.repo,
      path: record.path,
      branch: record.branch,
      head: record.head,
    })),
    now: hostFn(() => Date.now()),
  })
  const session = await openConversation({
    key: record.id + "/chief",
    generation: input.generation ?? record.head,
    globals,
    home: input.home,
  })
  return { ok: true, session }
}
