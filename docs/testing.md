# Testing

The gate is split by what a suite needs, not by how fast it looks.

```sh
pnpm test:unit          # protocol, plumb, cutlist, standin, board/view — parallel
pnpm test:integration   # jig-cli, joggle, board, room, treadle — serialized
pnpm test               # unit, then integration
pnpm check:fast         # format:check && typecheck && test:unit
pnpm check:full         # the whole gate; `pnpm check` is an alias
```

`test:integration` runs with `--workspace-concurrency=1`. Those suites bind ports,
spawn detached processes and create candidate-environment rooms/VMs; two of them at once turns a real
failure into an `EADDRINUSE` in an unrelated package. The unit tier is safe to run in
parallel because it has no shared OS resource.

## Determinism

A test that writes a timestamp must write it relative to a clock it owns.

- Use `test/clock.ts` in `@autotelic/board`. `testClock()` returns one `now` and
  `iso(offsetMs)` so a receipt, its events and the `now` handed to the reader cannot
  drift apart. Never put a literal date in a fixture that production code compares
  with the real clock; it passes today and reads as "stale" next year.
- Golden JSON cannot call `Date.now()`. Load it through `relativeDates(value, clock)`
  (or pass a shared `fromMs` when several files form one conversation) so the whole
  fixture moves by one delta and its internal intervals survive.
- Pick ports with the kernel, not with arithmetic. Bind port 0 on the host the server
  will use and read the assignment (`test/net.ts`'s `freePort` / `boundPort`). A
  random port in a fixed range can already belong to another process. A fixed port is
  acceptable only when the test is about that exact port, and the reason belongs in a
  comment.
- Timeouts live in the package config (`packages/board/vitest.config.ts` sets
  `testTimeout` and `hookTimeout` to 30s for process/VM startup). Keep a per-test
  override when a case genuinely needs more, or less, than the floor.

## Flake policy

Retries never make a flaky test correct. Fix the cause: a deterministic clock, an
ephemeral port, a serialized integration tier, or a real readiness check instead of a
sleep. Do not add `retry` to hide a failure that reproduces.

A retry is allowed only as a documented, temporary ceiling on the three heaviest
integration suites — currently none need one. If one does, put `retry: 1` in that
suite's own config with a comment naming the infrastructure race (not the assertion)
and the issue that will remove it. A retry that turns a red run green without that
comment is a regression, not a fix.

The board suite is expected to pass three consecutive runs. If it does not, the
second run is evidence of a real race: report the failing case and fix the cause
before touching the gate.
