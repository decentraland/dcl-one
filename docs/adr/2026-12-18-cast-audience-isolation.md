# Cast viewers use a separate LiveKit room

- Status: Accepted
- Date: 2026-12-18

## Context

Cast is a public broadcast. Admission to a private World grants no Cast viewing exception,
including for the owner. A scene contains player microphones and other tracks in addition
to the broadcast. A watcher with a subscription to that room could receive player media
even with all publishing permissions disabled.

## Decision

The signed watcher endpoint requires a current scene stream credential. Only an open,
unrestricted World is eligible. Existing scene and platform checks still apply. A successful
response includes `isolated: true`. A hidden viewer joins `cast-view:<access UUID>` with
subscription permission only. A wallet has one live viewer session per broadcast.
Joining the same broadcast from another tab or device replaces the earlier connection.
The signed wallet attribute lets moderation find all sessions, including connections
made with older credentials. Device checks use the signed request and the wallet's
recorded device at issuance. Later checks use the wallet and its recorded device.

Gatekeeper resolves the source from the stream record, verifies access and supervises
a media relay. The relay receives two short-lived room tokens through standard input.
It subscribes only to the active credential's streamers, presentation bots and verified
ingress, and republishes their audio and video into the audience room. It mirrors mute
changes per track. Player tracks, scene data messages and presenter controls stay in the
scene. The viewer can select among publications using their track IDs.

## Consequences

Each active broadcast needs a relay process and bandwidth for the selected tracks.
Every five seconds Gatekeeper checks the stream, World policy and at least one eligible
viewer. One background sweep per room checks the remaining wallets, eight at a time.
A large audience can take multiple intervals to sweep. Gatekeeper closes
the audience when the source is invalid or becomes private. A confirmed ban triggers
removal of all sessions for that wallet. If LiveKit cannot remove a viewer, Gatekeeper
stops the broadcast to avoid sending media to a barred participant. A transient lookup
failure leaves that viewer connected without counting them toward renewal. If nobody can be verified, the relay receives no renewal and stops after
15 seconds without a successful check. Revocation is subject to polling and provider delay.

Deploy the compatible Sites viewer before enabling the endpoint. Stop old watcher
issuers on every replica, drain existing `watch:` participants from scene rooms and allow
previous credentials to expire before declaring the cutover complete. Keep watching
disabled during a rollback to a version that issues scene credentials. See the
[relay operations guide](../../services/catalyst/cast-relay/README.md).
