# Pre-registration

**Nothing in this directory binds until it is signed.** A `status: draft` file is a proposal: it records what
would be measured, on which split, against which baselines, with which stopping rule, so that the metric block
can be reviewed before any number exists. It does not gate anything.

A promotion is valid only when:

1. the pre-registration it names has `status: signed` and a signature from the human operator — the agent may
   prepare a pre-registration, never sign one;
2. the promoting receipt carries `clearedGate` (`A-fidelity` or `B-correctness`) and the exact numbers behind
   the verdict;
3. the same person did not sign both the pre-registration and the promotion.

A test in `packages/standin` fails if a promotion receipt exists while any pre-registration in this directory is
still `draft`. That is deliberate: it is the one rule that cannot be forgotten by accident.

Current state: `v1` and `v2` are **drafts**. `v2` supersedes `v1`, and both carry two `pending` hashes — the
natural-group source and the verification split — because "natural" without a fixed source is not reproducible.
