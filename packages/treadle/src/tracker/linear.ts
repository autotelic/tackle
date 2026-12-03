import type { LoopConfig } from '../config.ts'
import {
  markdownComment,
  markdownReadLatestNotes,
  markdownReadReceiptHistory,
} from '../loop/markdown-tracker.ts'
import { parseBaseFromBody } from '../loop/tracker-parse.ts'
import {
  type Issue,
  type ParkReason,
  type State,
  type TrackerAdapter,
  TrackerUnavailable,
  type Transition,
  type TransitionResult,
} from './types.ts'

/**
 * Linear, as the queue (provider-contract.md §3–§7).
 *
 * - **Identity**: the stable key is Linear's UUID; the human key is the
 *   identifier (`AUT-320`). Branch and journal names derive from the identifier
 *   lowercased (`loop/aut-320`, `log/aut-320/`) so they never collide with the
 *   markdown tracker's `loop/16`.
 * - **State**: workflow *names* from config (`ready`, `working`, `done`), plus a
 *   `parked` label (Linear has no parked concept) and an optional `review`
 *   state. With no `review` configured, opening a PR leaves the issue in
 *   `working` — honest, and it keeps the issue out of the ready queue.
 * - **Blockers**: explicit `blocks` / `blocked_by` relations only. Parents are
 *   context (Linear parents are usually epics and gating on them deadlocks).
 * - **Journal**: receipts stay in the local markdown directory (`issues.dir`),
 *   never in a Linear comment: the JSON envelope does not survive an API that
 *   normalises whitespace and that humans edit.
 * - **Errors are not empty**: every transport failure throws
 *   `TrackerUnavailable`; an empty queue is only ever an empty queue.
 */

type Gql = (query: string, variables?: Record<string, unknown>) => Promise<unknown>

type Node = {
  id: string
  identifier: string
  title: string
  description?: string | null
  url?: string
  state?: { name?: string; type?: string } | null
  parent?: { identifier?: string } | null
  labels?: { nodes: { name: string }[] }
  relations?: { nodes: Rel[] }
  inverseRelations?: { nodes: InverseRel[] }
}
type Rel = {
  type: string
  relatedIssue?: { identifier?: string; state?: { type?: string } } | null
}
type InverseRel = {
  type: string
  issue?: { identifier?: string; state?: { type?: string } } | null
}

type Snapshot = {
  at: number
  nodes: Node[]
  /** identifier → identifiers that must be done before it can start */
  blockers: Map<string, string[]>
  states: Map<string, string> // name → id
  labels: Map<string, string> // name → id
  teamId: string
  url: Map<string, string>
}

const TTL_MS = 15_000
const cache = new Map<string, Snapshot>()

const PROJECT_QUERY = `query($id: String!) {
  project(id: $id) {
    name
    teams(first: 1) { nodes { id states(first: 60) { nodes { id name } } labels(first: 100) { nodes { id name } } } }
    issues(first: 250) {
      nodes {
        id identifier title description url
        state { name type }
        parent { identifier }
        labels(first: 20) { nodes { name } }
      }
    }
  }
}`

const RELATIONS_QUERY = `query($id: String!) {
  issue(id: $id) {
    relations { nodes { type relatedIssue { identifier state { type } } } }
    inverseRelations { nodes { type issue { identifier state { type } } } }
  }
}`

const OPEN_STATES = new Set(['completed', 'canceled'])

export function linearAdapter(options: {
  config: LoopConfig
  /** Injectable for tests: returns the GraphQL `data` payload or throws. */
  gqlFn?: Gql
  /** Injectable for tests. */
  nowFn?: () => number
  fetchFn?: typeof fetch
}): TrackerAdapter {
  const { config } = options
  const issuesConfig = config.issues
  const project = issuesConfig.project
  if (!project) throw new Error('linear tracker selected but issues.project is not set')
  const journalDir = issuesConfig.dir
  if (!journalDir) throw new Error('linear tracker selected but issues.dir (journal) is not set')
  const doneName = issuesConfig.done ?? 'Done'
  const reviewName = issuesConfig.review
  const nowFn = options.nowFn ?? (() => Date.now())

  const gql: Gql =
    options.gqlFn ??
    (async (query, variables) => {
      const key = process.env.LINEAR_API_KEY
      if (!key) throw new TrackerUnavailable('linear', 'LINEAR_API_KEY is not set')
      const fetchFn = options.fetchFn ?? fetch
      let response: Response
      try {
        response = await fetchFn('https://api.linear.app/graphql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: key },
          body: JSON.stringify({ query, variables: variables ?? {} }),
        })
      } catch (error) {
        throw new TrackerUnavailable('linear', 'request failed', error)
      }
      if (!response.ok) {
        throw new TrackerUnavailable('linear', `HTTP ${response.status}`)
      }
      const body = (await response.json()) as { data?: unknown; errors?: unknown }
      if (body.errors) throw new TrackerUnavailable('linear', JSON.stringify(body.errors))
      if (body.data === undefined) throw new TrackerUnavailable('linear', 'no data in response')
      return body.data
    })

  const fetchSnapshot = async (): Promise<Snapshot> => {
    const data = (await gql(PROJECT_QUERY, { id: project })) as {
      project?: {
        teams?: {
          nodes: {
            id: string
            states?: { nodes: { id: string; name: string }[] }
            labels?: { nodes: { id: string; name: string }[] }
          }[]
        }
        issues?: { nodes: Node[] }
      } | null
    }
    const projectNode = data.project
    if (!projectNode?.issues) {
      throw new TrackerUnavailable('linear', `project ${project} not readable`)
    }
    const team = projectNode.teams?.nodes[0]
    if (!team) throw new TrackerUnavailable('linear', `project ${project} has no team`)
    const nodes = projectNode.issues.nodes
    const blockers = new Map<string, string[]>()
    // Relations are batched: one nested query for 250 issues trips Linear's
    // complexity cap (the sync hit this — tools/sync-linear.mjs batches by 8).
    for (let i = 0; i < nodes.length; i += 8) {
      const batch = nodes.slice(i, i + 8)
      const results = await Promise.all(
        batch.map((node) =>
          gql(RELATIONS_QUERY, { id: node.id }).then(
            (payload) =>
              (
                payload as {
                  issue?: {
                    relations?: { nodes: Rel[] }
                    inverseRelations?: { nodes: InverseRel[] }
                  }
                }
              ).issue,
            (error: unknown) => {
              throw new TrackerUnavailable(
                'linear',
                `relations for ${node.identifier} failed`,
                error,
              )
            },
          ),
        ),
      )
      batch.forEach((node, index) => {
        const issue = results[index]
        const open = (state?: { type?: string }) => !OPEN_STATES.has(state?.type ?? '')
        const blockersFor: string[] = []
        for (const rel of issue?.relations?.nodes ?? []) {
          if (rel.type === 'blocked_by' || rel.type === 'blockedBy') {
            const other = rel.relatedIssue
            if (other?.identifier && open(other.state)) blockersFor.push(other.identifier)
          }
        }
        for (const rel of issue?.inverseRelations?.nodes ?? []) {
          if (rel.type === 'blocks') {
            const other = rel.issue
            if (other?.identifier && open(other.state)) blockersFor.push(other.identifier)
          }
        }
        blockers.set(node.identifier, blockersFor)
        node.relations = issue?.relations
        node.inverseRelations = issue?.inverseRelations
      })
    }
    return {
      at: nowFn(),
      nodes,
      blockers,
      states: new Map((team.states?.nodes ?? []).map((state) => [state.name, state.id])),
      labels: new Map((team.labels?.nodes ?? []).map((label) => [label.name, label.id])),
      teamId: team.id,
      url: new Map(nodes.filter((n) => n.url).map((n) => [n.identifier, n.url as string])),
    }
  }

  const snapshot = async (): Promise<Snapshot> => {
    const cached = cache.get(project)
    if (cached !== undefined && nowFn() - cached.at < TTL_MS) return cached
    let fresh: Snapshot
    try {
      fresh = await fetchSnapshot()
    } catch (error) {
      // Any failure a test double or the transport raises is unavailability —
      // never an empty queue (provider-contract.md §5.4).
      if (error instanceof TrackerUnavailable) throw error
      throw new TrackerUnavailable('linear', 'project read failed', error)
    }
    cache.set(project, fresh)
    return fresh
  }

  const numeric = (identifier: string): number => {
    const value = Number.parseInt(identifier.replace(/\D+/g, ''), 10)
    return Number.isFinite(value) ? value : 0
  }

  const displayOf = (node: Node): string => node.identifier
  const branchOf = (node: Node): string => `loop/${node.identifier.toLowerCase()}`
  const slugOf = (node: Node): string => node.identifier.toLowerCase()

  const toIssue = (node: Node, snap: Snapshot): Issue & { state: State | null } => {
    const openBlockers = snap.blockers.get(node.identifier) ?? []
    return {
      number: numeric(node.identifier),
      displayId: displayOf(node),
      branch: branchOf(node),
      slug: slugOf(node),
      title: node.title,
      body: node.description ?? '',
      ...(parseBaseFromBody(node.description ?? '') === undefined
        ? {}
        : { base: parseBaseFromBody(node.description ?? '') }),
      blockedBy: {
        nodes: openBlockers.map((identifier) => ({
          number: numeric(identifier),
          state: 'OPEN',
        })),
        totalCount: openBlockers.length,
      },
      state: stateOfNode(node),
    }
  }

  const stateOfNode = (node: Node): State | null => {
    const name = node.state?.name
    const labelNames = (node.labels?.nodes ?? []).map((label) => label.name)
    if (labelNames.includes(issuesConfig.parked)) return 'parked'
    if (name === issuesConfig.ready) return 'ready'
    if (name === issuesConfig.working) return 'working'
    if (name === doneName) return 'done'
    if (reviewName !== undefined && name === reviewName) return 'review'
    return null
  }

  const nodeOf = async (handle: string): Promise<{ node: Node; snap: Snapshot } | null> => {
    const snap = await snapshot()
    const wanted = handle.toUpperCase()
    const node = snap.nodes.find(
      (candidate) =>
        candidate.identifier.toUpperCase() === wanted ||
        candidate.id === handle ||
        branchOf(candidate) === handle,
    )
    return node === undefined ? null : { node, snap }
  }

  const resolveLabel = async (name: string): Promise<string> => {
    const snap = await snapshot()
    const existing = snap.labels.get(name)
    if (existing) return existing
    const data = (await gql(
      `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { issueLabel { id name } } }`,
      { input: { teamId: snap.teamId, name } },
    )) as { issueLabelCreate?: { issueLabel?: { id: string; name: string } } }
    const created = data.issueLabelCreate?.issueLabel
    if (!created) throw new TrackerUnavailable('linear', `cannot create label ${name}`)
    snap.labels.set(created.name, created.id)
    return created.id
  }

  const setStateName = async (handle: string, name: string): Promise<TransitionResult> => {
    const found = await nodeOf(handle)
    if (found === null) return { ok: false, reason: 'conflict', current: null }
    const snap = found.snap
    const stateId = snap.states.get(name)
    if (!stateId) {
      return { ok: false, reason: 'unsupported', detail: `no workflow state named "${name}"` }
    }
    cache.delete(project)
    await gql(
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
      {
        id: found.node.id,
        input: { stateId },
      },
    )
    return { ok: true }
  }

  const transition = async (t: Transition, handle: string): Promise<TransitionResult> => {
    const current = await state(handle)
    if (current === 'missing') return { ok: false, reason: 'conflict', current: null }
    if (t.to === 'review') {
      if (current !== null && current !== 'working')
        return { ok: false, reason: 'conflict', current }
    } else if ('from' in t && t.from !== undefined && current !== t.from) {
      return { ok: false, reason: 'conflict', current }
    }
    const found = await nodeOf(handle)
    if (found === null) return { ok: false, reason: 'conflict', current: null }

    if (t.to === 'working') return setStateName(handle, issuesConfig.working)
    if (t.to === 'ready') return setStateName(handle, issuesConfig.ready)
    if (t.to === 'done') return setStateName(handle, doneName)
    if (t.to === 'review') {
      if (reviewName !== undefined) return setStateName(handle, reviewName)
      // With no review state configured, PR-open leaves the issue in working:
      // honest, and out of the ready queue. Nothing to write.
      return { ok: true }
    }
    // parked: a label (Linear has no parked state). The reason goes in the note
    // the caller writes. `labelIds` replaces the set, so read the current ids
    // first and re-send them with the parked label added.
    const labelId = await resolveLabel(issuesConfig.parked)
    const currentLabels = (await gql(
      `query($id: String!) { issue(id: $id) { labels { nodes { id } } } }`,
      { id: found.node.id },
    )) as { issue?: { labels?: { nodes: { id: string }[] } } }
    const ids = (currentLabels.issue?.labels?.nodes ?? []).map((label) => label.id)
    cache.delete(project)
    await gql(
      `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
      {
        id: found.node.id,
        input: { labelIds: [...new Set([...ids, labelId])] },
      },
    )
    return { ok: true }
  }

  const state = async (handle: string): Promise<State | null | 'missing'> => {
    const found = await nodeOf(handle)
    return found === null ? 'missing' : stateOfNode(found.node)
  }

  return {
    kind: 'linear',
    supports: { notes: true, nativeBlockers: true, reviewState: reviewName !== undefined },

    listReady: async () => {
      const snap = await snapshot()
      return snap.nodes
        .filter((node) => stateOfNode(node) === 'ready')
        .filter((node) => (snap.blockers.get(node.identifier) ?? []).length === 0)
        .map((node) => toIssue(node, snap))
        .sort((a, b) => a.number - b.number)
    },

    listWorking: async () => {
      const snap = await snapshot()
      return snap.nodes
        .filter((node) => stateOfNode(node) === 'working')
        .map((node) => toIssue(node, snap))
    },

    listAll: async () => {
      const snap = await snapshot()
      return snap.nodes.map((node) => toIssue(node, snap))
    },

    read: async (handle) => {
      const found = await nodeOf(handle)
      return found === null ? null : toIssue(found.node, found.snap)
    },

    state,
    transition,

    note: async (handle, body) => {
      const found = await nodeOf(handle)
      if (found === null) throw new TrackerUnavailable('linear', `issue ${handle} not found`)
      await gql(
        `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
        { input: { issueId: found.node.id, body } },
      )
    },

    issueUrl: async (handle) => {
      const found = await nodeOf(handle)
      return found === null ? null : (found.snap.url.get(found.node.identifier) ?? null)
    },

    // Journal: local markdown, keyed by the frozen slug.
    readReceipts: async (handle) => markdownReadReceiptHistory(journalDir, handle),
    recordPass: async (handle, body) => markdownComment(journalDir, handle, body),
    resetBudget: async (handle) =>
      markdownComment(journalDir, handle, '<!-- treadle:budget-reset -->'),
    notes: async (handle, limit) => markdownReadLatestNotes(journalDir, handle, limit),
  }
}

/** The reason a park carries (provider-contract.md §5.5) — kept for callers that project it. */
export type { ParkReason }
