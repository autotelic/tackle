# shop — the reference control repo

This is what a control repo looks like: a private repo that depends on `@autotelic/stack`, names
one machine and one project, and declares the project's golden and workstreams. It holds no
application code, no checkout and no secret value.

```
examples/shop/
├─ alchemy.run.ts        the stack: machine, golden, bench, conversations
└─ package.json          no scripts: the workspace glob resolves it, nothing runs it
```

## Why it lives here

It is the reference implementation of the shape described in `docs/constraints.md` and
`docs/bench.md`, and it is a client — exactly like `examples/self` is a client of cutlist. A real
operator's control repo is a separate private repo; this one keeps the shape exercised in-tree.

## What it declares

- **machine / Macbook** — the tailnet host, the app's domain, the proxy port and the factory home;
  the `Macbook` resource starts the preview proxy and generates the DNS daemon.
- **golden** — the image, the pinned repo, install/seed/boot, the front door, and the 64 MiB
  snapshot budget.
- **bench** — one fork of the golden on `:32100`, with the same resources and budget.
- **conversations** — the chief and the worker, the only two durable minds per workstream.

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

It restores `bench-v1` (the prepared node:26 bench with postgres, redis, the app and the front
door), boots supervisor, publishes `:32100`, and writes the route the proxy reads. This is the
whole on-Mac path through `@autotelic/stack`: `ensureBench` → `msb` → supervisor → front door →
route table.

## What it does not declare

- a pass, a gate run or a lease (ledger rows, not inventory);
- a domain default or a port allocator (the machine resolves both);
- a secret (references only);
- a hosted backend (the provider dispatches by `bench.backend`; local is the first adapter).
