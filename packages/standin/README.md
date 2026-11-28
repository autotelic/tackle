# @autotelic/standin

**A local stand-in behind joggle's judgement seam.** It has no model, no encoder, and no
network. It answers from a registry of heads and names every question it cannot answer.
That is the whole package: proof that the seam admits a provider which abstains instead of
guessing, and a ledger that says what the run did not decide.

## What a head is

A head is a function from the encoded state a question reads to one of Effect's
`Decision.Answer` shapes:

```ts
type Head = (input: Schema.Json) => Decision.Answer<Decision.Any>

const registry = new Registry()
registry.register("verdict", (input) => ({
  label: "reimplements",
  probabilities: { reimplements: 0.9, legitimate_local: 0.1 },
  confidence: 0.9,
}))
```

The input is the JSON the wire would carry, not the repository object. A head cannot read
state the question did not declare. Heads are registered by the decision name a rule used
(`verdict@3`) or by the question hash, and a lookup that finds neither is a miss. There is
no fallback head: a near-miss with a default answer is a guess with extra steps.

A head that throws, returns the wrong shape, names a label the definition does not offer,
or returns a distribution that does not sum to one is reported as `head-failed`. It is never
turned into a zero-probability answer — zero means "the head looked and said no".

## What a miss is

A miss is a question with no answer. Its reason is one of:

| Reason        | Meaning                                                        |
| ------------- | -------------------------------------------------------------- |
| `no-head`     | The registry had no head for this question.                    |
| `head-failed` | A head existed but threw, or produced a value Effect rejected. |

The question itself is the unit, as the wire sees it: `(tag, instructions, criteria,
state paths)`. Its identity is the decision's tag plus a short hash of its encoded
definition, so a head trained on a question survives the candidate changing underneath it
and fails loudly when the question's wording changes.

## What the ledger records

`MissLedger` is append-only and keyed by question hash. Each row records:

```ts
{
  questionHash: "1234abcd",
  kind: "Classify",
  labelSet: ["reimplements", "legitimate_local"],
  reason: "no-head",
  count: 3,
  firstSeen: 1770000000000,
  lastSeen: 1770000001000,
}
```

`snapshot()` returns the rows in render order, and `render()` prints one line per row,
sorted by count then hash so two runs over the same ledger are byte-identical:

```text
miss  Classify  3 questions  no-head  1234abcd  ['reimplements','legitimate_local']
```

The CLI reads a ledger and prints it; it never writes one:

```sh
standin misses --ledger .joggle/misses.json --format text
standin misses --ledger .joggle/misses.json --format json
```

A malformed ledger decodes to empty. A stale artifact must degrade to silence, never to
false findings.

## Why abstention is a first-class answer

Most judging systems treat "I don't know" as a soft failure and then round it to a number,
because a number is easier to consume. That rounding is the bug this package exists to
prevent: a zero-probability guess is indistinguishable from a confident "no", and a
confident "no" that nobody actually made is worse than no answer at all. For a conformance
tool the asymmetry is stark — a missed question costs a training-queue item or one skipped
rule, while a fabricated answer enters the report, the baseline, and the next reviewer's
belief. Abstaining is therefore a successful outcome with a name, a reason, and a count.
The miss ledger is the product: aggregated over real repositories, it says which heads are
worth building next, and a run that made zero network calls can still show exactly what it
did not decide.

## The baseline, the evaluation, and the gate

The corpus is balanced by family on purpose -- forty `reimplements`, forty
`legitimate_local`, forty `near_miss` (which lands on the legitimate label) -- and the ledger
is not. `standin baseline` reports the constant-majority predictor both ways, under two names,
so neither can stand in for the other:

```sh
standin baseline --corpus packages/joggle/testdata/single-path-corpus.jsonl \
  --prior 0.85 --majority legitimate_local --out packages/standin/testdata/single-path-baseline.json
```

`priorWeightedAccuracy` is the 0.85 the ledger's shape implies; `balancedAccuracy` is the
0.50 a two-label split suggests. A head is scored with `standin evaluate`, whose
`--head` is a manifest carrying a map from item hash to label (or `none`, which marks every
item unlooked):

```sh
standin evaluate --corpus <jsonl> --head <manifest|none> --threshold 0.5 --out <json>
node scripts/promote.mjs --verification <json> --head <manifest>
```

`scripts/promote.mjs` is the gate, and its exit code is the contract. It reads the
verification's per-item `decisions` (label, predicted-or-null, group) and prints one line in
every case. The verdict is `promote` only when macro recall -- abstentions counted wrong --
beats the prior by at least 0.05 **and** the 95% paired group-bootstrap interval of the
difference excludes zero. A lower bound under 0.05 is `provisional`; a point under the margin
or an interval that includes zero is refused with the numbers. A label with fewer than 30 test
items, fewer than five groups, or an interval too wide to resolve five points is
`insufficient_data`, never a failure. Coverage below 0.70 is a refusal reason and never a pass;
abstaining at the threshold still joins the unlooked bucket in `evaluate`, but the primary
metric counts it as a miss.

## Gate A, Gate B, and the receipt

The v2 pre-registration (`docs/standin/preregistration/v2.json`) splits promotion into two
claims, and `scripts/promote.mjs --gate A|B` checks one at a time.

**Gate A (fidelity)** claims the head _reproduces the teacher_ on natural,
repository-grouped questions. `classifyFidelity` scores macro recall against the teacher
with unanswered items counted wrong, minority recall (recall on the teacher's non-majority
answers, the number a constant head cannot buy), and coverage, with the always-majority
prior printed in its own row beside the head; `noulFidelity` scores sign agreement at the
rule threshold and mean absolute difference from the teacher's probability, scoring
abstentions at the teacher's base rate and charging them to coverage. Both refuse under the
pre-registration's thin-sample rules (fewer than five repositories, fewer than thirty pooled
items on a label, fewer than five items of a label in a repository), and both refuse to
compare two sides whose repositories do not match.

**Gate B (correctness)** would claim the head is _better than the teacher_ -- right where
the teacher may be wrong. That needs human review or sandbox execution, and neither exists
here, so `--gate B` refuses with `no human or execution labels present` and exits non-zero.

**`promoted` alone is an incomplete claim.** A promotion receipt always carries
`clearedGate: "A-fidelity" | "B-correctness" | "none"`, because "the head agrees with the
teacher" and "the head is right" are different sentences, and a reader who sees only
`promoted` cannot tell which one was checked. A margin over the prior -- the metric block
below, still what `--gate A` reads when the verification names no teacher -- clears neither
gate, and its receipt says so: `none`.

## Structural features, and the leak audit

Before any head is trained there is one number worth having: what a purely structural
feature set can do. `standin matrix` featurises the state and audits the columns in one
artifact, and it is the only thing in this package that reads a corpus without a head:

```sh
standin matrix --corpus packages/joggle/testdata/single-path-corpus.jsonl \
  --out packages/standin/testdata/single-path-features.json
# rows 120  cols 122  stump 0.67  prior 0.85  leaks: 0  diversity 0.98 (119/122) gate pass  separability pass
```

Every feature is computed from `state` alone, and the vocabulary is derived from paths in
whatever state it is handed: object/array/scalar counts per top-level key, max depth and max
array length, a key-name histogram, string shape (length, line and word buckets, camel /
snake / kebab / plain separators, never the string itself), numeric counts and bucket
min/max, and the absent markers (nulls, empty arrays and objects, duplicate key names).
`panel.fields.count` is the length of the array at that path, and array indices collapse to
`[]` so `panel.fieldTypes[].types.count` aligns across rows with different array lengths.
Opaque keys such as atom hashes collapse the same way; an id may not become a column. No
source text, raw identifier, name hash, `label`, `provenance` or `labelSet` reaches a name
or a value, and `forbidden` refuses a vocabulary that names one. `featureSchemaHash` is a
sorted-names hash, so the artifact says which columns its numbers belong to.

Five audits read the same table:

| Audit            | Question                                                  | Result here               |
| ---------------- | --------------------------------------------------------- | ------------------------- |
| `diversity`      | Do at least 70% of the columns vary?                      | yes; 119/122 columns vary |
| `purity`         | Can a lookup on one feature value read the label off?     | no column is perfect      |
| `recoverability` | Can one feature and one threshold beat chance, in-sample? | 0.67 raw / 0.50 balanced  |
| `separability`   | Does one feature beat chance on held-out groups?          | no; top five are 0.50     |
| `forbidden`      | Does a feature name carry the answer?                     | no findings               |

The matrix is a floor, not a result: the stump is fitted and scored on the same table, so
0.67 is the constant-majority raw accuracy, not a claimed signal. The purity table is clean
and the leak count is zero.

`diversity` is the gate that has to run first. A corpus whose columns are constant makes
separability pass because nothing could split, not because the label was independent of
shape. `diversity` counts each feature's distinct values and fails below 70% varying. The
gate is deliberately path-agnostic: a constant `stage` family is one scalar key on every
row, not evidence that the table is degenerate, so the share is the whole test.

`separability` is the audit with a held-out split. It fits one feature and one threshold on
the training groups and scores balanced accuracy on the groups it did not see, over ten folds
keyed by `provenance.group`:

```sh
standin separability --corpus packages/joggle/testdata/single-path-corpus.jsonl
# standin: separability folds 10 groups 40  ...  gate pass (limit 0.55)
```

Both reports live in `single-path-features.json`; the generator's manifest keeps only the
hash, seed, versions, counts and groups. The command's exit code is the gate: any feature
above 0.55 fails the pass and names the offending feature on stderr. The generator emits the
same structural plan for all three families -- atoms, helpers, refs, prelude and decorations
are chosen before a family is -- and changes only semantics that occupy the same source
length, so every column scores 0.50 out of fold while the structure still varies. The gate has
a fixture test with a deliberately planted feature; a pass there would mean the gate, not the
corpus, was the thing that was easy.
