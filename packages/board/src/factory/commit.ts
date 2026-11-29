import { readEvents, type Event } from "./events.ts"

/** The paths a `git status --porcelain` line list changed. */
export const changedPaths = (status: string): ReadonlyArray<string> =>
  status
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).trim())

const textOf = (payload: unknown): string => {
  if (typeof payload !== "object" || payload === null) return ""
  const value = payload as {
    readonly identifier?: unknown
    readonly title?: unknown
    readonly description?: unknown
    readonly task?: unknown
  }
  return [value.identifier, value.title, value.description, value.task]
    .filter((part): part is string => typeof part === "string")
    .join("\n")
}

const labelOf = (event: Event): string | undefined => {
  const payload = event.payload
  if (typeof payload !== "object" || payload === null) return undefined
  const value = payload as { readonly identifier?: unknown; readonly task?: unknown }
  if (typeof value.identifier === "string") return value.identifier
  if (typeof value.task === "string") return value.task.split("\n")[0]?.slice(0, 60)
  return undefined
}

/**
 * A commit subject derived from the files that actually changed.
 *
 * The pass's first event is not the owner of a dirty tree: a failed pass can leave files that a
 * later pass ships beside its own. Match each changed path against the pending events' contract
 * text; one match names the ticket, several name a mixed sweep, and no match says the workstream
 * rather than inventing a ticket.
 */
export const subjectFor = async (input: {
  readonly id: string
  readonly changed: ReadonlyArray<string>
  readonly pass: number
  readonly home?: string | undefined
}): Promise<string> => {
  const pending = (await readEvents({ id: input.id, home: input.home })).filter(
    (event) => event.status === "pending",
  )
  const matched = pending.flatMap((event) => {
    const text = textOf(event.payload)
    const label = labelOf(event)
    if (label === undefined) return []
    return input.changed.some((path) => text.includes(path)) ? [label] : []
  })
  const labels = [...new Set(matched)]
  if (labels.length === 1) return "factory: " + labels[0]
  if (labels.length > 1) return "factory: " + labels.length + " tickets — " + labels.join(", ")
  return "factory: " + input.id + " worktree (pass " + input.pass + ")"
}
