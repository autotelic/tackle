# The preview surface

ENVIRONMENT 3/4. `factory up` starts a workstream's services on its reserved
ports (`docs/environment-plan.md`, Slice 2). `factory preview` turns the `ui`
service into a URL a human can open **from another machine on the tailnet**, one
click, with a fresh dev token.

```
factory preview --id <id> [--ttl <seconds>] [--token-command <cmd>] [--pin | --unpin] [--touch] [--json]
factory preview list [--json]
factory preview sweep [--json]
```

## What it produces

```jsonc
{
  "version": 1,
  "workstream": "shakti-perms",
  "url": "http://macbook-pro.tailbd1623.ts.net:21000/?token=tok-…",
  "host": "macbook-pro.tailbd1623.ts.net",
  "port": 21000,
  "token": "tok-…",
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

## The three decisions

**The URL is absolute and tailnet-named.** `host` comes from the same
`tailscale status --json` self entry `/presence` already carries
(`packages/board/src/tailnet.ts`), and `port` is the `ui` field of the workstream's
port block (`packages/board/src/factory/ports.ts`). `localhost` would be a
preview of nothing a reader on another device can reach. The board's
origin-relative route `/preview/<id>/` (`packages/board/src/preview.ts`) is the
in-board surface; this is the one-click one.

**The token comes from the app, not from us.** `--token-command` (or
`FACTORY_TOKEN_COMMAND` in the environment, default `pnpm -s dev:token`) runs in
the workstream's worktree with `PORT`/`PORT_UI` set and `FACTORY_WORKSTREAM` named.
Its last stdout line is the token. Every `factory preview` call mints anew: an
older pass's token is one the app may have rotated, and a stale credential is a
preview that renders a login wall. An empty token is a refusal, never a URL.

**The TTL is recorded, not slept on.** `expiresAt` is `lastActivityAt + ttl`;
`--pin` clears it and `--unpin` restarts it from now. `factory preview --touch`
records that a reader opened the URL (`factory preview sweep`, or a daemon tick,
stops every unpinned preview past its expiry).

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
| token             | `token generator printed no token: <cmd>` / `token generator failed: …`                   |

## Tests

`packages/board/test/factory-preview.test.ts` pins the URL shape, the generator
call (command, cwd, port) and its freshness, every refusal above, expiry and
touching, pinning, and that the sweeper stops only expired, unpinned previews.
