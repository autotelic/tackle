# Teacher labels 2 — `joggle/reversal` groups

The second teacher pass over the same eight pinned checkouts as census 2. It labelled all
199 judgement candidates (`groups`), with 0 misses. These are pilot labels, not a training
corpus and not a promotion.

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

## Command

```sh
joggle corpus --rule joggle/reversal --natural --label teacher \
  --repo /Users/togmund/autotelic/tackle --org autotelic \
  --repo /Users/togmund/autotelic/shakti-v2 --org autotelic \
  --repo /tmp/census-repos/zod --org colinhacks \
  --repo /tmp/census-repos/drizzle-orm --org drizzle-team \
  --repo /tmp/census-repos/fastify --org fastify \
  --repo /tmp/census-repos/mikro-orm --org mikro-orm \
  --repo /tmp/census-repos/typeorm --org typeorm \
  --repo /tmp/census-repos/trpc --org trpc \
  --out docs/standin/labelled/reversal-groups/2
```

Run as `node --conditions=development packages/joggle/src/main.ts` (joggle 0.18.0) under the
key in the process environment.

## Labelable distribution

`already_named` is code-decidable, so it is reported in the `decidableLabels` block and
excluded from these labelable counts and from the support test. `unrelatedShare` uses the two
labelable labels as its denominator.

| repo        | rows | one_thing | unrelated | already_named | unrelatedShare |
| ----------- | ---: | --------: | --------: | ------------: | -------------: |
| drizzle-orm |    5 |         3 |         2 |             0 |          0.400 |
| fastify     |    0 |         0 |         0 |             0 |            n/a |
| mikro-orm   |   10 |         0 |         8 |             2 |          1.000 |
| shakti-v2   |  149 |        92 |        43 |            14 |          0.319 |
| tackle      |   19 |        19 |         0 |             0 |          0.000 |
| trpc        |    3 |         1 |         1 |             1 |          0.500 |
| typeorm     |   10 |         3 |         3 |             4 |          0.500 |
| zod         |    3 |         2 |         1 |             0 |          0.333 |

Pooled labelable: **one_thing 120, unrelated 58** (178 rows), minority share 0.325843.
The non-majority label is `unrelated`, supplied most by `shakti-v2`. The separate
`already_named` block has 21 rows, also most supplied by `shakti-v2`.

## Support

**`pilot`** — the labelable pooled counts clear the >=30-per-label bar, but only one repo
(`shakti-v2`) carries both `one_thing` and `unrelated` with >=5 each. The pre-registration
requires at least five such repos, so this is not `sufficient` and is not a scoring set.

## Hypothesis

Statement: library/documentation-shaped repos produce mostly `one_thing`, while
application-shaped repos produce more `unrelated`.

**Not supported — contradicted.** Pooled `unrelatedShare` is 0.625 for the library-shaped
repos (zod 0.333, drizzle-orm 0.400, fastify n/a, mikro-orm 1.000, typeorm 0.500, trpc 0.500)
versus 0.279 for the application-shaped ones (shakti-v2 0.319, tackle 0.000). The libraries
are more `unrelated`, not less, and they produce more `unrelated` than `one_thing` (15 vs 9).

## Shape note

The command writes all three labels. `distribution.json` was then post-processed to move
`already_named` into `decidableLabels`, recompute the labelable counts and minority shares,
apply the repo-coverage support test, and add the hypothesis block. No generator, rule,
metric source or gate was changed; `candidates.jsonl` and the answer cache are not committed.

## Files

- `labelled.jsonl` — one line per judgement candidate.
- `distribution.json` — per-repo and pooled counts, decidable block, support, hypothesis.
