/**
 * The tracker-neutral parsing the engine does on an issue's own fields:
 * a stacked base declared in the body, and the GitHub-shaped blocker edges the
 * adapters all normalise onto. Kept apart from `tracker.ts` so the adapters can
 * import it without importing the dispatch (and each other).
 */
import type { Issue } from '../tracker/types.ts'

/** An issue is blocked while any issue that blocks it is still open. */
export function hasOpenBlocker(issue: Issue): boolean {
  const blockedBy = issue.blockedBy
  if (!blockedBy) return false
  if (blockedBy.nodes.length > 0) return blockedBy.nodes.some((node) => node.state === 'OPEN')
  return blockedBy.totalCount > 0
}

/** Parse a `Base: <ref>` line out of an issue body (#17). */
export function parseBaseFromBody(body: string): number | string | undefined {
  const value = body.match(/^base:\s*(\S+)\s*$/im)?.[1]
  if (value === undefined) return undefined
  if (/^\d+$/.test(value)) return Number.parseInt(value, 10)
  return value
}

/**
 * Normalize an issue's declared base against what's already merged (#17): a
 * numeric base whose issue is done means the stack below has landed, so this
 * issue branches from the default branch instead.
 */
export function normalizeBase(issue: Issue, closedOrDone: Set<number | string>): Issue {
  if (issue.base === undefined) return issue
  const key = typeof issue.base === 'number' ? issue.base : String(issue.base)
  if (closedOrDone.has(key)) {
    const { base: _base, ...rest } = issue
    return rest
  }
  return issue
}
