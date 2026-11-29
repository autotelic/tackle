# ADR 0014 — the board extension delivers the factory notice

Status: accepted
Date: 2026-11-28

## Context

The factory's push edge was `notifyPass` shelling out to `pi-intercom`. The room/board
already owns the durable records — the workstream, its receipts, the event log, the desk — but
there was no session-side client that turned a change in those records into a turn. Intercom was
the only adapter that reached a live Pi session, so it became the transport instead of a bridge.

The board mailbox is a local, AT-shaped service; it does not have a Pi delivery client and its
senders are not yet signed. A file watcher over the truth the factory already serves is the
smallest client that does not invent a second store.

## Decision

1. `notify.transport` is `intercom` (default) or `board`. A board-transport workstream
   prefers the board extension, but falls back to intercom when no live extension heartbeat
   exists. The heartbeat is the difference between "the board client is watching" and "only
   the record exists". A board notice is acknowledged only when the client writes the ack for
   that notice; a heartbeat is not an acknowledgement.
2. `packages/board/extensions/factory.ts` is a Pi extension. It watches `FACTORY_HOME`'s
   workstreams and desk, reads `factory status --json`, filters records whose notify target is
   this session and whose transport is `board`, and injects one custom message through
   `pi.sendMessage` when the printed truth changes. It also watches
   `FACTORY_HOME/board/notices/<session>/`: `notifyPass` posts one JSON notice there, waits
   bounded for the matching `.ack`, and only then records `sent: true` for the board.
   `board-wake-unconfirmed` on the receipt means the ack did not arrive and intercom carried
   the notice instead.
3. The first scan seeds the signature; a plain start does not send the current status. Changes
   after that are delivered. `/factory-inbox` prints the current board truth for this session.
   The extension writes a heartbeat every 20 seconds; without a fresh heartbeat the factory
   sends through intercom rather than leaving the chief with silence.
4. The extension never writes factory state and never answers a desk item. It is a client of
   the same truth `factory status` serves.
5. The package is installed with `pi install ./packages/board` and loaded on `/reload` or the
   next session. The built `bin/factory.js` is preferred; a checkout falls back to the source
   CLI when `dist` is absent.

## Consequences

- A chief session can receive factory attention without intercom when the extension is live.
  The factory record is the source; the extension is the wake; intercom is the fallback, not
  the primary.
- The extension can only deliver while the session is running. If it is not loaded, the board
  still shows the truth and `/factory-inbox` is the manual pull; the notice times out and
  intercom carries it, with `board-wake-unconfirmed` on the receipt.
- A failed read is an `ui.notify` error, not a lost pass. The receipt remains the record.
- The board's wake is its ack: a notice that no client acknowledged is never reported as a
  board delivery, so the fallback cannot be mistaken for a quiet board.
