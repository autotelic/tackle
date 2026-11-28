# Features: what the head may see

A featuriser that returns constant columns has not measured the question. `pilot_instrument_mismatch` is a
first-class pilot verdict, and **zero-variance columns are a hard failure** — a 0.5 macro recall from a broken
featuriser must never be reported as a result.

## The boundary

| family       | examples                                                                                                                          | allowed?                        |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| **evidence** | counts, ratios, cardinalities, depths, array lengths, overlap between arrays, duplicate markers, type-shape variety               | **yes**                         |
| **verdict**  | anything containing the label, the teacher answer, `label_source`, provenance, split, or a boolean the rule's read uses to decide | **no — leak**                   |
| **fact**     | code-decided stages such as `exact`, `contained`, `already_named`                                                                 | **no — not judgement material** |

A feature is not a leak merely because it is close to the rule's reasoning. `fieldTypes entries per occurrence`
is a structural ratio describing the evidence — the head is supposed to learn from the same facts a human sees.
What is forbidden is a feature that _already contains the answer_, or one that restates a code-decided stage.

Per-rule engineered features that mirror a rule's `read` (`is_contained`, `all_fields_shared`) are not allowed. The
featuriser stays shape-generic and does not know which rule it is serving. A per-rule ratio is acceptable only
when it belongs to the same structural family for every rule and is declared before the run.

String values stay **shape-only** (length bucket, separator style, word and line counts) until an ablation proves
the raw value is not carrying the answer.

## The three tests that decide a contested feature

1. **single-feature stump** — if one feature alone approaches the teacher-agreement bar, it is a shortcut and the
   separability gate should refuse the corpus.
2. **ablation** — remove the feature; if performance collapses, inspect whether it carries the decision or is the
   only signal in a thin corpus.
3. **label invariance** — shuffle the labels and recompute; a real feature's association disappears, a leak's does
   not.

## Verdicts

`pilot_instrument_mismatch` · `pilot_underpowered` · `pilot_no_signal` · `pilot_repo_specific` · `insufficient_data`.
`sufficient_signal` is not admissible until five repositories carry both labels with >= 5 each, and none of these
verdicts is a promotion.
