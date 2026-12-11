# ADR 0026 — protocol has two doors, one version

Status: accepted
Date: 2026-12-10

## Context

`@autotelic/protocol` is the published conformance contract: config, report, baseline, catalog/doc,
zero dependencies. The factory needs record formats too (`BenchSpec`, `CapabilityRef`, `Delivery`,
`Preview`, `Lease`). Putting them in the root would make a private factory change move a public
package, and would teach the conformance tools about benches.

## Decision

1. **The root export stays the four seams plus primitives** (`Generation`, `Digest`, `RepoRef`,
   `ToolReport`). It grows additively only; a root export test pins the list and fails if a factory
   name appears.
2. **Factory formats live behind `./factory`.** They are internal, may break in 0.x, and are never
   re-exported from the root.
3. **The two streams have one direction of dependency**: the factory consumes conformance output as
   a `ToolReport` envelope; conformance never imports the factory. `jig` may import `protocol`; it
   may not import `protocol/factory`, `stack` or `board`.
4. **One package for now.** A future split is a move of `src/factory` into its own package; the
   subpath is the seam that makes it mechanical.

## Consequences

- The conformance contract is stable for consumers even while the factory formats churn.
- The package version still moves with factory changes (one version line); accepted while 0.x.
- A gate result records the artifact path and digest, not a re-description of conformance findings.
