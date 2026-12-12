# The preview surface

ENVIRONMENT 3/4. `factory up` starts a workstream's services on its reserved
ports (`docs/environment-plan.md`, Slice 2). `factory preview` turns the `ui`
service into a URL a human can open **from another machine on the tailnet**, one
click. It mints no credential: the app's own auth and the route are the facts
the preview owns.

```
factory preview --id <id> [--ttl <seconds>] [--pin | --unpin] [--touch] [--json]
factory preview list [--json]
factory preview sweep [--json]
```

## What it produces

```jsonc
{
  "version": 1,
  "workstream": "shakti-perms",
  "url": "https://macbook-pro.tailbd1623.ts.net:21000",
  "host": "macbook-pro.tailbd1623.ts.net",
  "port": 21000,
  "createdAt": "2026-05-01T12:00:00.000Z",
  "lastActivityAt": "2026-05-01T12:00:00.000Z",
  "idleTtlSeconds": 900,
  "pinned": false,
  "expiresAt": "2026-05-01T12:15:00.000Z",
}
```

The record lives beside the environment record:
`$FACTORY_HOME/environments/<id>.preview.json`. A malformed record reads as
absent, so a stale file can never advertise a URL nobody verified.

## The decisions

**The URL is absolute and tailnet-named.** `host` comes from the same
`tailscale status --json` self entry `/presence` already carries
(`packages/board/src/tailnet.ts`), and `port` is the `ui` field of the workstream's
port block (`packages/board/src/factory/ports.ts`). `localhost` would be a
preview of nothing a reader on another device can reach. The board's
origin-relative route `/preview/<id>/` (`packages/board/src/preview.ts`) is the
in-board surface; this is the one-click one.

**There is no token here.** A dev token minted by this module would be a second
credential authority beside the stack's capability resolver. `--token-command` is
still accepted so old commands parse, but it is ignored: the app's own auth and
the route are what the preview owns.

**The route is re-probed.** `createPreview` writes its row through
`upsertRoute`, which connects to the loopback UI port. A port that does not answer
is a refusal, and the stale route and record are removed rather than left
advertising a URL nobody can open.

**The TTL is recorded, not slept on.** `expiresAt` is `lastActivityAt + ttl`;
`--pin` clears it and `--unpin` restarts it from now. `factory preview --touch`
records that a reader opened the URL; `factory preview sweep` stops every
unpinned preview past its expiry.

## Refusals

A preview names the missing fact and exits non-zero:

| Missing           | Message                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| workstream record | `no workstream record for <id>`                                                           |
| environment `up`  | `no running environment for <id>; run factory up …`                                       |
| `ui` declaration  | `workstream <id> declares no ui service; run factory up --id <id> --service ui=<command>` |
| healthy probe     | `ui service for <id> is unhealthy`                                                        |
| port              | `ui service for <id> has no port`                                                         |
| tailnet name      | `no tailnet address for this machine; is tailscale up?`                                   |
| dead route        | `ui service for <id> does not answer on port <n>`                                         |

## Tests

`packages/board/test/factory-preview.test.ts` pins the URL shape, every refusal
above (including a dead route and its removal), expiry and touching, pinning, and
that the sweeper stops only expired, unpinned previews.
