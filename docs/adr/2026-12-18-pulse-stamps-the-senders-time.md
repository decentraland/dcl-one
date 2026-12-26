# ADR: Pulse stamps a player's state with the sender's time

- Status: Accepted
- Date: 2026-12-18

## Context

Pulse used to stamp each player state with the time its input reached the server. Jitter on the sender's connection moves every state in time by that jitter, so every observer draws a path whose speed saws. In the replication test rig, a straight 6 m/s run with 150±30 ms of uplink jitter changes the drawn velocity by 4.57 m/s over 0.1 s (P99), against 0.07 m/s on a clean network; about 0.4 m/s is clearly noticeable. The server cannot remove this alone: it never sees when the sender sampled a state. Receiver-side estimates fall short: re-stamping on the sender's 100 ms cadence fails for a sender with an uneven frame rate, and re-stamping from distance over speed runs into the position quantum.

Both clients that read Pulse, the Bevy explorer and Unity Explorer, read a state's `server_tick` per subject.

## Decision

- **Uplink.** `PlayerStateInput.sample_ms` (optional, field 2): the sender's monotonic clock in milliseconds, truncated to 16 bits. The clock is not rebased within a connection. At most 4 bytes per input.
- **Mapping.** Per sender, Pulse keeps the offset between that clock and its own: the fastest input fixes it, and it may rise 1 ms a second to follow drift and route changes. A slower input is placed earlier than its arrival by how much slower it came, at most 250 ms, and after the sender's previous state (1 ms after it when the window would put it at or before it, unless that is past its arrival). The first timed input, a reconnect and an input more than 2 s slower than the fastest start the offset afresh. A teleport keeps it: it changes neither the sender's clock nor its route. All arithmetic on `sample_ms` is modulo 2^16, so neither clock's wrap shows.
- **Downlink.** Every observer is sent that time wherever the wire carries the time of a subject's state: `server_tick` of single deltas, full states, joins, teleports and emote stops, the start of `EmoteStarted`, the batch per-subject sample age and `SceneAnimationChange.age_ms`. A state without its own sample time is placed by the subject's latest excess, which is zero for a sender that sends none.
- **One clock per subject.** Emote events are on the subject's timeline too: an emote stamped on arrival between deltas stamped on the sender's time would put the next delta up to 250 ms before it, and both clients drop a state no newer than the one they hold. An emote's start is placed once, on the snapshot that starts it, so every observer is told the same start.
- **Server logic stays on arrival time**: emote timers, ordering, interest, the history ring.
- **No protocol feature.** The receive path does not change, so a feature bit would only keep the better time from observers that never set it.

## Alternatives

- **The same behind a feature bit.** Observers would have to opt in to get a time they read the same way; the bit only gates a meaning change that both clients are safe with.
- **Relay the sender's raw clock to observers.** Every client would estimate each sender's offset itself, from samples that also carry the sweep and downlink noise, and unwrap each sender's 16-bit clock with state of its own per subject. It also costs every observer about 19 kbit/s at 50 visible players.
- **Re-stamp on the receiver.** See Context.

## Consequences

- A client that sends no `sample_ms` keeps arrival time; an older server skips the field.
- One subject's times can lie up to 250 ms behind another's that arrived at the same moment. The Bevy explorer's tick unwrap and its shared clock floor, a minimum of receive time minus tick, are unaffected: an earlier tick never lowers the floor. Unity Explorer compares times within one subject only.
- Each avatar's playback delay now covers its sender's uplink jitter, as it already covers the downlink's.
- `sample_ms` moves only its sender's own states, only within 250 ms before their arrival and never after it. Positions are already trusted from the client and nothing authoritative reads this time.
- Authoritative checks use arrival time (`PeerSnapshot.server_tick`); the placed time can be up to 250 ms earlier at the sender's choice, so a check that read it (speed or distance, a race or trigger judged by time, a hit rewound to when it was made) would give a cheater those 250 ms.
- A route that becomes slower for good by more than 250 ms keeps that sender's states 250 ms early until the offset creeps up to it.
- Batches without the sample-tick feature still stamp every subject with the flush time, which can lie after the subject's next emote event; no client reads batches yet.
