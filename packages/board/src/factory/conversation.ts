import {
  hostFn,
  makeMsb,
  msbRunner,
  openConversation,
  type ConversationSession,
  type Msb,
} from "../provider.ts"
import { benchGlobals } from "./bench-tools.ts"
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
  /** The bench engine; injected so a conversation can be tested without a daemon. */
  readonly msb?: Msb | undefined
}): Promise<WorkstreamConversation> => {
  const record = await readWorkstream({ id: input.id, home: input.home })
  if (record === undefined) return { ok: false, reason: "UnknownWorkstream: " + input.id }
  const msb = input.msb ?? makeMsb({ runner: msbRunner() })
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
    // The bench is the workstream's machine; the conversation's only filesystem and shell.
    // The bench is the deployed one, not necessarily the workstream id: the control repo
    // names it (`factory-wiring`), and a conversation must reach the machine the pass uses.
    ...benchGlobals(msb, record.bench?.id ?? record.id),
  })
  const session = await openConversation({
    key: record.id + "/chief",
    generation: input.generation ?? record.head,
    globals,
    home: input.home,
  })
  return { ok: true, session }
}
