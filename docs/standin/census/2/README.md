# Natural-candidate census 2

The second census pass: the same existing `joggle/reversal` census over eight pinned
checkouts, adding application-shaped repositories to the five-repo pilot. Nothing here is
labelled, no model was called, and no repository code was executed.

## Commits

| repo        | org          | HEAD                                       |
| ----------- | ------------ | ------------------------------------------ |
| tackle      | autotelic    | `0ca7febf563e90fee3807b1380840753003763f8` |
| shakti-v2   | autotelic    | `4992f61bd3298df4117460002b8e4b8032c089d4` |
| zod         | colinhacks   | `d40c329910436e528d3c26cb1b9179e05abebf05` |
| drizzle-orm | drizzle-team | `3bcb6a27ec1f4f1602aeeb0af2f5aec61010d72d` |
| fastify     | fastify      | `c38830f1c658e11d0599ad15cf226f4f7ace7091` |
| mikro-orm   | mikro-orm    | `dd82982c125fcee846a7e6382b08816a543ff988` |
| typeorm     | typeorm      | `bd0585e55be986d199a45f56d47d298da6f5711e` |
| trpc        | trpc         | `07180f3a07094649340d864db9f5cb4a22dfbe7b` |

Each checkout was read at its current commit with types off through the existing workspace
loader.

## Command

```sh
joggle corpus --rule joggle/reversal --natural \
  --repo /Users/togmund/autotelic/tackle --org autotelic \
  --repo /Users/togmund/autotelic/shakti-v2 --org autotelic \
  --repo /tmp/census-repos/zod --org colinhacks \
  --repo /tmp/census-repos/drizzle-orm --org drizzle-team \
  --repo /tmp/census-repos/fastify --org fastify \
  --repo /tmp/census-repos/mikro-orm --org mikro-orm \
  --repo /tmp/census-repos/typeorm --org typeorm \
  --repo /tmp/census-repos/trpc --org trpc \
  --out docs/standin/census/2
```

Run as `node --conditions=development packages/joggle/src/main.ts` (joggle 0.18.0).

## Yield

| repo        | files | candidates | decidable | judgement |
| ----------- | ----: | ---------: | --------: | --------: |
| tackle      |  1697 |       1719 |      1700 |        19 |
| shakti-v2   |  3093 |        781 |       632 |       149 |
| zod         |   526 |        165 |       162 |         3 |
| drizzle-orm |   969 |        569 |       564 |         5 |
| fastify     |   284 |         29 |        29 |         0 |
| mikro-orm   |  2178 |        178 |       168 |        10 |
| typeorm     |  3623 |        288 |       278 |        10 |
| trpc        |  1412 |        177 |       174 |         3 |

Pooled: **8 repos, 7 orgs, 3906 candidates** — decidable 3707, judgement 199, unreachable 0.
The split comes from the rule's own stage map: `exact` + `contained` are facts, `groups` is
the `expand` judgement. Effective groups (distinct structural hashes) are 3761.

## Files

- `census.json` — per repo and per org counts, the class split and `classSupport`.
- `feasibility.json` — pooled per class, the same split, cross-repo duplicate share,
  effective groups, and `support: "unknown"` (a class is a yield, not a label).

`candidates.jsonl` is deliberately not committed.
