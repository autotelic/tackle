# shop — the reference control repo

This is what a control repo looks like: a private repo that depends on `@autotelic/board/provider`, names
one machine and two projects, and declares each project's golden, workstream and chief. It holds no
application code, no checkout and no secret value.

The real operator control repo lives outside tackle. This copy exists so the shape stays runnable
and exercised in-tree, the same way `examples/self` is a client of cutlist.

```
examples/shop/
├─ alchemy.run.ts          composition: the stack, the machine, the two projects
├─ infra.ts                the msb client and the four provider layers, composed once
├─ machines/macbook.ts     host, tailnet address, proxy port, home, TLS material
├─ projects/shakti.ts      forestbuilder: golden, one workstream, one chief
├─ projects/tackle.ts      this repo: golden, one headless workstream, one chief
├─ smoke.ts                the on-Mac bench smoke, independent of Alchemy
└─ package.json            no scripts: the workspace glob resolves it, nothing runs it
```

## Run the stack

Build the stack first; the example runs the workspace sources through the `development` export.

```sh
pnpm --filter @autotelic/board/provider build
node --conditions=development examples/shop/alchemy.run.ts
```

`infra.ts` composes the `msb` client and `providers({ msb, e2b })` — Bench, Golden, Conversation and
Macbook. `E2B_API_KEY` is optional: without it the E2B backend is a typed refusal, not a fallback.

The machine needs a Tailscale IPv4 (`tailnetAddress()`) or an explicit `FACTORY_ADDRESS`. The
`Macbook` resource writes the proxy LaunchAgent and generates the DNS daemon plist; the DNS half
still reports `needs-root` with the exact command because port 53 is a privileged install.

## What the projects declare

- **shakti** — `shakti-golden` (node 26, Postgres, the app and its front door), the `perms-1862`
  workstream bench on `:32100`, and `perms-1862/chief`.
- **tackle** — `tackle-golden` (node + pnpm, no Postgres), the `factory-wiring` workstream on
  `:32200`, and `factory-wiring/chief`. Its gate commands — `oxlint`, `jig check --offline`,
  `pnpm test` — run as the golden's seed because the stack has no separate gate input yet.

A pass, a gate run, a lease and a route are not resources: they are history. The stack declares
what should exist; the board's receipts and the rate-limit ledger record what happened.

## The on-Mac smoke

```sh
node --conditions=development examples/shop/smoke.ts
curl -sk --resolve app.apps.test:32100:127.0.0.1 https://app.apps.test:32100/ -D -
# 302 → /redirect/app, the tenant resolved

# the same through the TLS proxy with a trusted wildcard
mkdir -p ~/.factory/tls
mkcert -cert-file ~/.factory/tls/preview.crt -key-file ~/.factory/tls/preview.key \
  apps.test '*.apps.test'
node packages/stack/bin/stack.js proxy --port 32080 \
  --key ~/.factory/tls/preview.key --cert ~/.factory/tls/preview.crt
curl -s --resolve app.apps.test:32080:127.0.0.1 https://app.apps.test:32080/ -D -

node --conditions=development examples/shop/smoke.ts --down
```

It restores `bench-v1`, boots supervisor, publishes `:32100`, and writes the route the proxy reads.
It is a direct `@autotelic/board/provider` call (`ensureBench` → `msb` → supervisor → front door → route
table), not an Alchemy deploy, so it works without the stack state.

## What it does not declare

- a pass, a gate run or a lease (receipts and ledger observations, not inventory);
- a domain default or a port allocator (the machine resolves the domain, the project names its
  port);
- a secret (references only; keys come from the environment);
- a hosted backend (the provider dispatches by `bench.backend`; local is the first adapter).
