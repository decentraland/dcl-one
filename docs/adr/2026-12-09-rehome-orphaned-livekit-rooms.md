# ADR: Recover LiveKit rooms left behind by a killed LiveKit server

- Status: Proposed
- Date: 2026-12-09

## Context

LiveKit stores its list of rooms in Redis, shared by all LiveKit servers. Each room is served by
one LiveKit server.

When a LiveKit server is asked to stop while players are connected, it waits for them to leave,
without a time limit. Kubernetes kills it after 30 s. Its rooms stay in the Redis list, but no
server serves them anymore. Asking LiveKit who is in such a room fails with
`503 "no response from servers"` after about 3 s.

LiveKit moves a room to a working server only when someone joins it or calls `CreateRoom` for
it. Before admitting a player to a World, the gatekeeper asks LiveKit who is in the World's rooms,
to enforce the player limit. For a room left behind, that question fails, so the gatekeeper refuses
every player. Nobody joins, so LiveKit never moves the room, and the World stays closed. Its scene
server does not start either, since it starts when a player joins.

## Decision

Every `serve` already checks all LiveKit rooms in the background, every few seconds. When a
listed room does not answer, the gatekeeper now calls `CreateRoom` with the room's name. LiveKit
then moves the room to a working server. The next check gets an answer, and players are admitted
again.

`CreateRoom` with only a name does not change an existing room: it keeps its ID, metadata and
timeouts. On a healthy room it does nothing.

A room that closes normally between the list and the question also fails with 503. So just before
repairing, the gatekeeper lists the rooms again and repairs only those still listed with the same
ID. Otherwise it would bring back a room that LiveKit or one of our cleanups had just closed.

The gatekeeper still refuses players while a room does not answer. It does not treat an unknown
room as empty, because that could let a World go over its player limit.

## Verified

Against LiveKit 1.13.10 and Redis, run locally:

- A server killed after waiting 30 s with a player connected left its room listed, and asking
  who was in it failed with 503.
- `CreateRoom` failed while LiveKit still counted the dead server, and succeeded about 5 s after
  the kill. The room kept its ID and metadata and answered again.
- `CreateRoom` on a room with a connected player changed nothing.

## Consequences

- A World closed by a killed LiveKit server opens again by itself, about 5–10 s after the kill.
- Limits: at most 64 rooms per check, 3 at a time, within 20 s; later checks handle the rest. If
  LiveKit lists rooms but cannot answer for any of them, each `serve` makes up to 64 extra calls
  per check, which fail harmlessly.
- This is a safety net. The deployment should also stop LiveKit properly: a second SIGTERM makes
  it disconnect its players, close its rooms and remove them from Redis, so none are left behind.
  The cost is that a room joined again afterwards is a new room, with a new ID and no metadata.
