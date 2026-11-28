# Natural-candidate census 1

The question: do real repositories yield enough candidates to make labelling — and
therefore a head — worth doing at all? The bar is **≥ 30 pooled test items per label
across ≥ 5 repos**. The yield was unknown, so this census measures it before anything
is labelled.

**Nothing here is labelled.** A `className` is the generator stage that produced the
candidate, not an answer. No model was called, no repository code was executed, and
the candidate corpus itself is not committed — only the two reports.

## What was run

```sh
joggle corpus --rule joggle/reversal --natural \
  --repo /Users/togmund/autotelic/tackle --org autotelic \
  --repo /Users/togmund/autotelic/shakti-v2 --org autotelic \
  --repo /tmp/census-repos/zod --org colinhacks \
  --repo /tmp/census-repos/drizzle-orm --org drizzle-team \
  --repo /tmp/census-repos/fastify --org fastify \
  --out /tmp/census-1
```

Each checkout was analysed at its current commit through the existing workspace loader,
with types off. The loader reads the working tree, so the two checkouts with uncommitted
work (tackle's cached answer shards, shakti-v2's untracked notes) were read as they stand;
neither difference is TypeScript source, and the commit ids above are the pinned reference.
`joggle/reversal` is the rule here because it is the one whose three
generator stages the census had to name (`groups`, `exact`, `contained`); the same mode
also ships a generator for `joggle/single-path` (`sites`), covered by
`packages/joggle/tests/census.test.ts`.

| repo        | org          | commit                                     | files | candidates |
| ----------- | ------------ | ------------------------------------------ | ----- | ---------- |
| tackle      | autotelic    | `0ca7febf563e90fee3807b1380840753003763f8` | 1697  | 1719       |
| shakti-v2   | autotelic    | `4992f61bd3298df4117460002b8e4b8032c089d4` | 3093  | 781        |
| zod         | colinhacks   | `d40c329910436e528d3c26cb1b9179e05abebf05` | 526   | 165        |
| drizzle-orm | drizzle-team | `3bcb6a27ec1f4f1602aeeb0af2f5aec61010d72d` | 969   | 569        |
| fastify     | fastify      | `c38830f1c658e11d0599ad15cf226f4f7ace7091` | 284   | 29         |

Pooled: 5 repos, 4 orgs, 3263 candidates — `exact` 2664, `contained` 423, `groups` 176.

## Which count is a yield

A generator class is not a label. `joggle/reversal` walks three stages, and only the
third asks: the first two are decided by facts the run already has. The split is therefore
computed from the rule's own stage map (`reversalClassSupport` in
`packages/joggle/src/rules/reversal.ts`), not from a count chosen per repository.

| class       | count | stage      | `supportedFor` | decision | proof in `packages/joggle/src/rules/reversal.ts`                           |
| ----------- | ----- | ---------- | -------------- | -------- | -------------------------------------------------------------------------- |
| `exact`     | 2664  | `contract` | `fact`         | none     | the contract stage, `exactGroups`, lines 177–178                           |
| `contained` | 423   | `combine`  | `fact`         | none     | the combine stage, `containmentPairs`, lines 219–224                       |
| `groups`    | 176   | `expand`   | `expand`       | `expand` | the expand stage, `fieldGroups` then `DecisionModel.decide`, lines 257–276 |

`decidable` is `exact` + `contained` (3087): those candidates feed a fact stage and can
never produce a teacher label. `judgement` is `groups` (176): only this class reaches the
`expand` decision (`one_thing` / `unrelated` / `already_named`). `unreachable` is anything
whose class is absent from the rule's stage map or whose state is missing a fact that
stage declares; it is counted, never treated as yield. In this census it is 0, because
every generator emitted the state its stage reads.

Each report carries the same three numbers and a `supportedFor` map naming what each
bucket feeds: `decidable → fact`, `judgement → expand`, `unreachable → null`. The
`classSupport` array is the table the split was computed from.

## Files

- `census.json` — per repo (count, per-class counts, split, file count, commit), per org,
  the repo/org/candidate totals, the pooled `split`, and `classSupport`. `split` is
  `{ decidable, judgement, unreachable, supportedFor }`.
- `feasibility.json` — `pooledPerClass`, the same pooled `split` and `classSupport`,
  `crossRepoDuplicateShare` (per repo, the share of its candidates whose structural hash
  occurs in another repo), the pooled share, `effectiveGroups`, and `support: "unknown"`
  with the reason in `note`.

The structural hash is a hash of the candidate's primary atom with repository paths left
out, so a duplicate across two checkouts is visible rather than erased by the path. The
effective-group count is the number of distinct structural hashes — 3179 clusters over
3263 candidates, so the corpus is not one idiom repeated. The requested crude alternative,
`1 + (1 - crossRepoDuplicateSharePooled)` = 1.995709, is reported beside it and labelled
as the sanity number it is, not as a cluster count.

`support` stays `unknown` because there are no labels yet: a class is a yield, not
evidence that ≥ 30 items per label exist. That measurement needs the labelling pass this
census is deciding whether to run.
