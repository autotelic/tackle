# Rule selection: influence decides keep/delete, frequency decides train/don't

Two axes were being collapsed in earlier drafts, and the collapse turns an influence table into a deletion list.

|                    | **high natural frequency**                                      | **low natural frequency**                                   |
| ------------------ | --------------------------------------------------------------- | ----------------------------------------------------------- |
| **high influence** | **head candidate** — train it, and the lift is worth the corpus | **keep it judged, do not train it** — `reversal` lives here |
| **low influence**  | **delete the question, hold the fact** — rung 3                 | **delete the rule**                                         |

## What this settles about reversal

The eight-repo census (176 then 178 judgement candidates, 149 of them in `shakti-v2`) plus the
hypothesis result — libraries `unrelatedShare` 0.625 against applications 0.279 — says the rule's
frequency is **anti-correlated with type discipline**: `fieldGroups` fires where field sets recur
without a named type, which is brownfield code, not greenfield. Fourteen findings in this tree are
real; the rule works.

So `reversal` is **high influence and low frequency**: it stays judged, and it is not trained. The
question is not "should we delete it" but "should we ever distil it", and the answer is no until a
low-discipline corpus exists to train on — a different sampling frame with its own costs.

A rule's frequency is a property of the codebase, not of the rule. A rule's docs should say which
codebases it is for; `reversal` is a brownfield detector and the corpus we built is greenfield.

## How the next rule is chosen

Rank by **influence × natural frequency** and take the next rule from the top-left cell. Frequency
is measured by the census (unlabelled candidates per rule per repo); influence comes from the
ablation (findings changed when the shape's answers are replaced by the prior). Neither is a proxy
for the other, and neither alone is a reason to train.

## Verdicts the pilot may report

With exactly one repository carrying both labels at >=5, leave-one-repo-out has one informative fold:
there is no CI and no generalisation. So:

- `sufficient_signal` is **not an admissible verdict** in this pre-registration unless at least five
  repos carry both labels with >=5 each;
- a signal on one repo is a reason to find more repos of the **same discipline**, never a reason to
  promote;
- the reserved verdicts are `pilot_underpowered`, `pilot_no_signal`, `pilot_repo_specific`
  (signal, but only on one repository's idiom), and `insufficient_data`;
- `pilot_repo_specific` is never a promotion: an app-idiom signal is a hypothesis that needs other
  applications, not a result.

**Delete the head, not the rule.** Reversal's stage 1 (exact copies) and stage 2 (contained sets)
are facts and stay rule output; the stage-3 question -- is this field set one thing? -- is the part
that may never have enough natural support to distil. If it doesn't, the stage-3 head is retired and
the rule keeps earning its keep.

And the experiment did not test applications: the three repos added (mikro-orm, typeorm, trpc) are
libraries and frameworks too. So we have one application and eight libraries; the population the rule
is for has not been sampled yet, and more libraries cannot answer it.

Synthetic data stays the generator proof and the separability fixture. It becomes training data only
once a natural set exists to measure it against — otherwise the generator defines the task.
