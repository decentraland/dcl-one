# Reserve World capacity when issuing player tokens

## Context

Several Catalyst processes can observe the same vacant place before a player
connects to LiveKit. World players can request tokens through the World comms
routes, their legacy adapter alias, or the scene adapter.

## Decision

After checking access, the gatekeeper serializes player grants in PostgreSQL
for each World capacity budget. The lobby has one budget. All scene rooms of
the same World share a second budget. All issuing replicas must use the same
`MAX_USERS_PER_WORLD` setting.

Admission combines a recent LiveKit observation with unexpired player grants.
Each physical room and participant identity counts once. The same wallet in
two scene rooms takes two places. Observed Cast participants count toward the
budget. The authoritative scene server is exempt. A full LiveKit observation
retains the existing refusal even for a player requesting a replacement token.

The gatekeeper commits the grant before returning a token. A lost response
therefore holds its place until expiry, and a retry for the same room and
identity can reuse that grant while the observed population permits it.
Reservation expiry covers the original token lifetime, provider verification
leeway and the age of the occupancy observation. This expiry calculation
assumes synchronized PostgreSQL and LiveKit clocks. A lagging provider clock
extends the period in which it accepts the original token.

## Consequences

Apply the additive schema before starting updated issuers. During a rolling
upgrade, an older issuer can still return a token without a reservation. For a
cutover that accounts for all original player grants, stop old issuance and
allow its last token lifetime, verification leeway, final second and occupancy
sample age to elapse. With five-minute tokens and synchronized clocks this is
six minutes and six seconds. If either the reservation store or occupancy
observation is unavailable, admission returns a retryable refusal.
Public presence continues to report observed participants.

LiveKit can refresh a connected participant's credentials and authorize a
reconnection directly. Cast and ingress also create media participants outside
the player-token paths. A hard limit on simultaneous media participants across
multiple rooms would require enforcement at those joins as well.
