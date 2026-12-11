# @autotelic/stack

The factory as Alchemy resources. One package, five providers, no project knowledge.

```
Golden ──fork──▶ Bench ──publish──▶ Preview
  │               │
  │               └─ exec / start  (the agent's hands)
  └─ install · seed · boot         (the image's contract)

Conversation ── session record (the kernel runs it)
Capability   ── lease (Deadbolt · Doppler · env)
```

## Resources

| Resource       | Lifetime | Owns                                                      |
| -------------- | -------- | --------------------------------------------------------- |
| `Golden`       | weeks    | one warm bench per project; install, seed, boot; retained |
| `Bench`        | days     | one fork, one published port, one boot command; retained  |
| `Conversation` | weeks    | the record of a role and its harness; retained            |

`Machine` and `Kernel` are configuration: a machine is a host, a domain, a proxy port and a home;
the kernel is the board daemon, which owns history. There is no resource for a pass, a gate run or
a lease — those are ledger rows.

## The adapter

`msb.ts` is argv in, JSON out:

```ts
const msb = makeMsb({ runner: msbRunner() })
const attributes =
  yield *
  ensureBench(msb, {
    id: "perms-1862",
    golden: "shakti",
    backend: "local",
    arch: "arm64",
    hostPort: 32100,
    resources: { cpus: 2, memoryMib: 1536 },
    snapshots: { maxFilesystemStateMib: 64 },
  })
// attributes.url === "https://shaktitrees.localhost:32100"
```

The runner is injected, so the command shapes are tested without a daemon: `create` publishes one
port and turns on the host network group; a fork names its source; `exec` passes env and workdir
before the sandbox name; `inspect` treats a missing sandbox as absence, not failure.

## The three verbs

`sandboxes.ts` is the shape a harness needs — `open`, `suspend`, `remove`, and an `exec`/`start`
handle. It is the same contract `@alchemy.run/ai` expects, kept dependency-free until that package
is adopted.

## Preview

Three operator commands, no Alchemy:

```sh
stack routes                               # the live route table (~/.factory/routes.json)
stack host up --domain apps.test --address 100.x.y.z --cert K --key C  # proxy agent + DNS plist
stack host status                          # proxy running, dns needs-root or running
stack proxy --port 32080 --key K --cert C  # TLS, Host preserved including its port
stack dns serve --domain apps.test --address 100.x.y.z   # the wildcard resolver
stack dns plist --domain apps.test --address 100.x.y.z   # a LaunchDaemon for port 53
```

`Macbook` is the same host as an Alchemy resource: it refuses a missing certificate, starts the
proxy as a user LaunchAgent, and reports the resolver's root step instead of pretending a user
process can bind port 53.

The resolver answers `<domain>` and every name under it with the tailnet address, and NXDOMAIN
for everything else. `scripts/preview-dns-install.sh` installs it as a root daemon; the Tailscale
admin console still needs the split-DNS entry, because the console takes an address without a
port. `docs/preview-dns.md` has the chain and the certificate step.

## The conversation runtime

`session.ts` is the mind: a psychoscript session, saved to bytes under `~/.factory/sessions/`.

```ts
const session = await openConversation({ key: "perms-1862/chief", generation, globals, home })
await session.evaluate("const helper = (n) => double(n) + 1") // turn 1
await session.evaluate("return helper(20)") // 41, turn 9
await session.save() // kilobytes, atomic
await session.trim({ all: true }) // cold bindings to the blob store
```

A snapshot is generation-stamped; a mismatch throws `GenerationMismatch` instead of resuming a
stale mind. The interpreter has no ambient I/O: `globals` is the whole capability surface.

## Capability

`capability.ts` resolves a reference and returns a value-bearing lease. The record (tier, account,
expiry) is the protocol's; the value is runtime-only and goes to one sink: `egress` for local and
Archil (HTTP header substitution), `env` for E2B (where there is no header to substitute). The
value never enters stack state or the ledger.

## What this package refuses

- No `status` verb. `read` observes; `reconcile` converges.
- No pass, gate, or lease resource. History is the board's.
- No project names, no repo URLs, no domain defaults. Those are the control repo's.
- No secrets. References only.
