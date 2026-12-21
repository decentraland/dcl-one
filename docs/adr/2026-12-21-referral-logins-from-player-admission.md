# ADR: Referral logins from signed player admission

- Status: Proposed
- Date: 2026-12-21
- Status changed: 2026-12-21
- Extends: [Referral logins from the comms handshake](2026-11-23-referral-logins-from-comms-handshake.md).
- Decision: Count successful signed scene and world player admissions through the existing referral login recorder.

## Context

The Unity and mobile clients do not submit `client-login`. A world-only visit
need not open `/ws`, and the mobile client can disable archipelago independently
of its scene connection. Those players still make signed admission requests for
their scene or world. Referral progress must not depend on which server replica
handles that request or on opening the archipelago connection.

## Decision

After a successful player token mint, these routes submit a login for the wallet
established by their existing signed-fetch verifier:

- `POST /get-scene-adapter`;
- `POST /worlds/{name}/comms`;
- `POST /worlds/{name}/scenes/{id}/comms`;
- `POST /get-comms-adapter/world-{name}`.

Authentication, freshness, bans, world permissions, scene resolution and capacity
checks keep their existing behavior. Refused requests submit nothing. Server and
scene-script credentials do not become player login sources. Analytics events
remain separate from these authenticated observations.

Every serving replica installs one login dispatcher when Social writes are on.
Its HTTP admissions and any `/ws` handshakes share the existing limits: 16
concurrent attempts, 4,096 admitted tasks, a five-second attempt timeout and three
attempts. No task holds a database connection while waiting to retry. Saturation,
shutdown and exhausted retries retain the existing counted-drop behavior; a later
player admission can supply the missing login. Root shutdown cancels and drains
the same dispatcher alongside jobs on every replica.

An HTTP observation's stable ID derives from its verified wallet and signed
request timestamp. Its occurrence is that timestamp capped at handler entry,
before verification or minting, so a fast client clock cannot credit tomorrow.
Comms keeps this UTC occurrence date across retries; a request received after
midnight for the preceding date
cannot supply another login day. `/ws` snapshots its server time at admission.
The explicit `client-login` endpoint retains its UTC processing-date contract.
All sources share the referral row lock, receipts, quota, grant, notification and
reward intent; repeat admissions cannot duplicate a completed grant.

## Saved progress

At cutover, legacy consumers drain their queued logins and stop before the final
referral import. `migrate.py referral-login-days` then unions an exported JSONL of
Redis login dates into unfinished referrals, in one transaction. It validates the
whole export first, supports a rollback trial and never creates a referral, grant,
receipt or notification. Repeated imports preserve dates already held. The command
requires confirmation that legacy writers are stopped and Social writes remain
off. The [migration mapping](../../tooling/migration/sources/social-service-ea/MAPPING.md#referral-state)
gives the operational order.

## Coverage and validation

Signed scene admissions cover mobile sessions with archipelago off; signed world
lobby and scene admissions cover world-only sessions. `/ws` and owned Explorer
`client-login` remain supported. Sessions that use neither a signed admission nor
`client-login`, including entirely offline comms, supply no authenticated login
observation through these sources.

Database tests cover scene and world admissions without a socket, non-connector
replicas, refused or paused admissions, stable retries across UTC dates, referral
grant and notification uniqueness, and the grant count used by referral badges.
Migration tests cover union, repetition, rollback, invalid input and preservation
of terminal referrals. These checks establish server behavior; they do not claim
a deployed cutover or a run of the desktop or mobile application.
