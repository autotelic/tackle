import { readEvents, type Event } from "./events.ts"

/** The paths a `git status --porcelain` line list changed. */
export const changedPaths = (status: string): ReadonlyArray<string> =>
  status
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3).trim())

/** Linear escapes underscores in prose; git paths do not. Match the same string. */
export const normalizeContractText = (text: string): string =>
  text.replaceAll("\\\\_", "_").replaceAll("\\_", "_")

const textOf = (payload: unknown): string => {
  if (typeof payload !== "object" || payload === null) return ""
  const value = payload as {
    readonly identifier?: unknown
    readonly title?: unknown
    readonly description?: unknown
    readonly task?: unknown
  }
  return normalizeContractText(
    [value.identifier, value.title, value.description, value.task]
      .filter((part): part is string => typeof part === "string")
      .join("\n"),
  )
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
  if (labels.length === 1) return labels[0]!
  if (labels.length > 1) return labels.length + " tickets — " + labels.join(", ")
  return input.id + " worktree (pass " + input.pass + ")"
}

/**
 * Which dirty paths the factory is allowed to commit.
 *
 * Tracked files are the branch's own history and always ship. An untracked path ships only when
 * a pending contract names it; otherwise it is scratch (`__probe.mjs`, a second README rewrite)
 * and is left for its author. The sweep must not turn experimentation into history.
 */
export const selectShipPaths = async (input: {
  readonly id: string
  readonly status: string
  readonly home?: string | undefined
}): Promise<{ readonly paths: ReadonlyArray<string>; readonly scratch: ReadonlyArray<string> }> => {
  const entries = input.status
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 3)
    .map((line) => {
      const raw = line.slice(3).trim()
      // A rename is `R  old -> new`; both ends are real paths and `git add` needs both.
      const paths = raw.includes(" -> ") ? raw.split(" -> ").map((path) => path.trim()) : [raw]
      return { untracked: line.startsWith("??"), paths }
    })
  const pending = (await readEvents({ id: input.id, home: input.home })).filter(
    (event) => event.status === "pending",
  )
  const contracts = pending.map((event) => textOf(event.payload))
  const paths: Array<string> = []
  const scratch: Array<string> = []
  for (const entry of entries) {
    for (const path of entry.paths) {
      if (!entry.untracked || contracts.some((text) => text.includes(path))) paths.push(path)
      else scratch.push(path)
    }
  }
  return { paths, scratch }
}
