# Multiplayer channels

The contracts between the multiplayer controller (`catalyst-multiplayer`), the scene pod's
supervisor, the headless engine, Pulse and the telemetry collector. Both sides of a channel build
against this page; a change to a field changes this page in the same change. Design:
[§ Scene host](comms-crate.md#scene-host) and the
[pod-per-scene ADR](../../../../docs/adr/2026-11-28-multiplayer-pod-per-scene.md).

No channel is merged yet. Versioning is additive throughout: a consumer ignores fields it does not
know, and a breaking change takes a new version (`v2` route, `v: 2` envelope, new proto field or
new command).

## Scene pod metadata

The controller writes these when it creates a scene pod and never changes them afterwards, except
`room-empty-since`, `logged-restarts` and the one-time `failed-at`. The supervisor reads them through a downward API
volume (it has no cluster API access). The controller reads them from the cluster API; the
collector finds the pod by the request's source address and reads them from the cluster API.

Pod name: `scene-` followed by the first 40 hex characters of
`sha256(canonical room name + "\n" + entity hash)`. Two replicas that create the same scene get
the same name, and the second create fails with a conflict that the controller treats as success.

Labels (selectable):

| Label | Value |
|---|---|
| `app.kubernetes.io/name` | `scene-pod` |
| `app.kubernetes.io/managed-by` | `multiplayer` |
| `multiplayer.decentraland.org/entity-hash` | the scene's entity hash |
| `multiplayer.decentraland.org/schema` | `1` |

A pod whose `schema` label is not `1` belongs to another version of the controller: it is skipped,
never deleted, and the credentials endpoint answers it `not-assigned`.

Annotations (all strings):

| Annotation | Value | Read by |
|---|---|---|
| `multiplayer.decentraland.org/room` | canonical LiveKit room name: `w1:…` for a world scene, `scene:<node realm>:<entity hash>` for Genesis City (below) | controller |
| `multiplayer.decentraland.org/realm` | the realm name exactly as that realm's `/about` reports it (`configurations.realmName`), read by the controller | supervisor (`add-scene` `realm`, telemetry), controller (grant `Realm`), collector |
| `multiplayer.decentraland.org/scene-key` | the scene key of the legacy telemetry record shape | supervisor (telemetry), collector |
| `multiplayer.decentraland.org/entity-hash` | entity hash (same as the label) | supervisor, collector |
| `multiplayer.decentraland.org/urn` | `urn:decentraland:entity:<hash>?=&baseUrl=<content>/contents/` | supervisor (`add-scene` `urn`) |
| `multiplayer.decentraland.org/base-parcel` | `x,y` | supervisor (telemetry), collector |
| `multiplayer.decentraland.org/parcels` | the scene's parcels, `x,y` joined by `;`: where the server holds it (Genesis `pointers`, or the world scene entry's `parcels`), never the metadata's list | controller (grant scope) |
| `multiplayer.decentraland.org/execution-id` | UUID, new for every pod | supervisor, collector |
| `multiplayer.decentraland.org/room-empty-since` | RFC 3339 time the room emptied, absent while occupied | controller (stop deadline) |
| `multiplayer.decentraland.org/engine-image` | the engine image, the full digest-pinned reference, written at creation, never patched | controller (credentials image check) |
| `multiplayer.decentraland.org/supervisor-image` | the supervisor image, the full digest-pinned reference, written at creation, never patched | controller (credentials image check) |
| `karpenter.sh/do-not-disrupt` | `"true"` from pod creation until deletion | Karpenter (blocks consolidation and defers eviction within any configured NodeClaim termination deadline) |
| `multiplayer.decentraland.org/logged-restarts` | engine and supervisor restart counts as two decimal integers separated by a comma | controller (claim a restart summary across replicas) |
| `multiplayer.decentraland.org/failed-at` | RFC 3339 time, in milliseconds, the controller found the pod failed or stuck; added once, never changed, absent on a healthy pod | controller (failure cooldown, credentials refusal) |

Genesis City's node realm is the node's `REALM_NAME` (default `main`), the
`configurations.realmName` of its `/about`, which players sign: its scene rooms are
`scene:<REALM_NAME>:<entity hash>`. The controller reads it once at startup and refuses to start
on a name no room can carry (empty, a world name, a `:`, surrounding whitespace); a changed
`REALM_NAME` needs a controller restart, which stops the pods of rooms named with the old one.
`main` stays Genesis City's id everywhere else: the allow list, storage, the scene key and the
gatekeeper's scene room routes. A `scene:main:<hash>` room on a node named otherwise, or any
other realm a player names, is never hosted.

The supervisor uses the annotations to build `add-scene`, its local logs and the resource
attributes of its telemetry export, which the collector overwrites. Every credential decision is
made by the controller from the pod object, never from what the supervisor sends.

## Credentials endpoint

Supervisor → controller, HTTP on the controller's in-cluster listener (not routed by the public
gateway). Network policy admits only scene pods.

`POST /internal/multiplayer/v1/credentials`

**Authentication.** `Authorization: Bearer <token>`, where the token is the pod's projected
service account token with audience `multiplayer-mint` and a 10-minute expiry. The kubelet
rotates it, and the supervisor re-reads the file before every request. A request without a
bearer is refused before the body is read; the content type and the body are checked next, and
the token only after them. The controller then:

1. validates the token with a TokenReview for that audience (a result is cached for 30 s) and
   takes the pod name and pod UID from the result;
2. loads that pod and checks the namespace, the `managed-by` label and the UID;
3. reads the scene the controller assigned to that pod from its annotations (the `schema` label
   is checked here) and checks that its realm is still allowed and its room name is still the
   one the node gives that scene;
4. checks that the pod is neither terminating nor stamped `failed-at`, that it holds exactly the
   `engine` container and the `supervisor` native sidecar and no ephemeral container, and that
   their images are pinned by digest and equal the pair recorded on it at creation.

The request names no scene. A token for another audience, a pod not created by the controller or
a stale UID is refused.

**Request** (`Content-Type: application/json`, at most 4 KiB):

```json
{
  "v": 1,
  "want": ["room-adapter", "storage-delegation", "credits-delegation", "pulse-grant"],
  "engineAddress": "0x0000000000000000000000000000000000000000",
  "engineStart": 0
}
```

- Credential requests list one or more distinct items in `want`. Renewals ask only for what is expiring.
- `engineAddress`: the engine's session address from its `starting` event; required with
  `pulse-grant`. It must be `0x` and 40 hex digits; the controller lowercases it. Otherwise the
  request is refused with 400 `bad-request`.
- `engineStart`: the engine container's restart count at the time of the request, from the
  supervisor's own count of engine starts. It must equal the pod status's restart count for the
  engine container, so the assignment string issued with a credits delegation never outlives an
  engine incarnation.

**Response** `200` (JSON, at most 64 KiB). Only the fields asked for are present:

```json
{
  "v": 1,
  "sceneId": "<entity hash>",
  "roomAdapter": "livekit:wss://<livekit host>?access_token=<token>",
  "storageDelegation": "<base64 storage delegation v1>",
  "creditsDelegation": { "assignment": "<execution id>:<engineStart>", "delegation": "<base64 credits delegation v1>" },
  "pulseGrant": { "payload": "<grant text>", "signature": "0x<65-byte signature>" }
}
```

- `roomAdapter`: the controller obtains it from the gatekeeper's `POST /get-server-scene-adapter`,
  signed with the authoritative key, for the pod's room: the signed `realmName` is the world's
  name, or for Genesis City the node's realm name. The LiveKit host is whatever the gatekeeper is
  configured with, the node's own LiveKit or LiveKit Cloud.
- `storageDelegation`: the existing world-storage delegation envelope
  (`rendering/bevy-explorer/source/crates/wallet/src/delegation.rs`: base64 JSON
  `{ v: 1, ephemeral, scope }`) for the pod's world, scene and base parcel. Its lifetime is
  `MULTIPLAYER_STORAGE_DELEGATION_TTL_MINUTES`, 45 minutes by default (10 to 60).
- `creditsDelegation`: the same envelope with an `Audience: credits` claim, bound to the pod's
  scene. Its lifetime is `MULTIPLAYER_CREDITS_DELEGATION_TTL_MINUTES`, 15 minutes by default
  (6 to 15: the credits server refuses a claim expiring more than 16 minutes ahead). The
  assignment is current only while the pod and its engine incarnation are. It is the last
  line of the signed claim (`Assignment: <execution id>:<engineStart>`), so a delegation names
  the run it was minted for and the controller does not reuse one across engine starts.
  Neither consumer accepts the line yet: the credits server (credits-server #654) and the
  engine's `CreditsDelegation::parse` refuse a claim with an unknown line until each is
  changed. Once it does, the credits server reads the line and does not check it against a
  live assignment, so a delegation still verifies until it expires. The supervisor forwards
  it and the engine reads it through the credits commands below; until its parser accepts
  the line, the engine answers each one with an `error` event.
- `pulseGrant`: see [Pulse scene-listener grant](#pulse-scene-listener-grant).
- `sceneId` lets the supervisor cross-check its downward API annotation; a mismatch is fatal.

Before minting, the controller re-checks that the entity hash is still the active entity for the
scene on the content server (5 s timeout) and is held at exactly the pod's recorded parcels. Each
request is logged with pod UID and kinds, never with the credential.

**Errors** (JSON `{ "error": "<code>" }`). Every answer, success or error, carries
`Cache-Control: no-store`.

| Status | `error` | Supervisor action |
|---|---|---|
| 400 | `bad-request`: malformed JSON, an unknown or repeated `want`, a missing or malformed `engineAddress` | fatal: exit 78 |
| 401 | `unauthenticated` (token missing, over 4 KiB, invalid, for another audience, or not a scene pod's), with `WWW-Authenticate: Bearer` | re-read the token; retry once, then exit 78 |
| 403 | `not-assigned`: the pod is gone, is in another namespace, has another UID, lacks the `managed-by` label, has another `schema`, has no readable assignment, its realm is no longer allowed or is now denied, its room is no longer the one the node names for the scene, or the scene is not held at the pod's base or at exactly its recorded parcels | exit 78 |
| 403 | `image-not-pinned`: the pod is not exactly the `engine` container plus the `supervisor` native sidecar, has an ephemeral container, or a container image is not pinned by digest, differs from the pair recorded on the pod at creation, or the record is missing | exit 78 |
| 403 | `adapter-refused`: the gatekeeper refused the room adapter with a 4xx (configuration, never an outage) | exit 78 |
| 409 | `terminating`: the pod is being deleted, or is stamped `failed-at` and held for the failure cooldown | exit 78 on initial mint. After adding the scene, request shutdown and exit 143 |
| 409 | `stale-engine`, body `{"error":"stale-engine","expectedEngineStart":N}` | adopt `N` when it is ahead of the local count (never a lower one), keep it for the run and retry at once; otherwise retry up to 5 times, 5 s apart, re-reading the restart count each time; then exit 78 |
| 409 | `superseded`: the content server names another entity active at the base parcel (nothing active there is `503`) | send `remove-scene`, exit 0 |
| 413 | `payload-too-large`: a body over 4 KiB | fatal: exit 78 |
| 415 | `unsupported-media-type`: a body that is not `application/json` | fatal: exit 78 |
| 429 | `rate-limited`, with `Retry-After` seconds; also more than 6 TokenReviews a minute caused by one caller address | wait `Retry-After` |
| 500 | `internal-error`: a Pulse grant that cannot be signed | retry like `503` |
| 503 | `upstream-unavailable`, with `Retry-After: 5`: the TokenReview, the cluster API, the gatekeeper or the content server failed, a storage or credits delegation could not be signed, or nothing is active at the scene's base | wait `Retry-After`, else retry with exponential backoff from 1 s to 30 s, full jitter |

The supervisor gives each request a 10 s deadline; a timeout, a connection error or any other 5xx
is retried like `503`, any other 4xx or a `200` that breaks this contract is fatal. Its
credentials endpoint URL (`MINT_URL`) is required and has no default.

**Images.** No pod is stopped or refused credentials because the configured images changed. The
controller records the engine and supervisor images on each pod at creation, in
`multiplayer.decentraland.org/engine-image` and `multiplayer.decentraland.org/supervisor-image`.
The endpoint accepts a pod whose spec images are pinned by digest and equal to that record,
whatever the current configuration says. New pods always get the current pair; an old pod keeps
its credentials until it stops for its own reasons, and is replaced by the current pair when its
room empties. The digest the runtime actually pulled is left to the admission policy, which lets
only the controller's service account create, update or patch scene pods
(`pods/ephemeralcontainers` included), refuses ephemeral containers, injects no sidecar, and
refuses any update that changes a container's image or a `multiplayer.decentraland.org/`
annotation other than `room-empty-since`, `logged-restarts` and the one-time `failed-at`. That policy, the RBAC and
the network policies of the scenes namespace are deploy prerequisites of the credentials
endpoint: without them its image and annotation checks prove nothing.

**Supervisor exit codes.** The controller reads them from the supervisor container's current
termination, else its last one:

| Code | When | Controller |
|---|---|---|
| 0 | `409 superseded`, after `remove-scene` | done; the only clean completion |
| 1 | setup error before the control channel opens, including a start count under `/run/scene-supervisor` that cannot be written, or the engine bridge or health listener stopping | restarted by the kubelet (never fails the pod) |
| 75 | `scene-broken` | restarted by the kubelet (never fails the pod) |
| 78 | fatal refusal from the credentials endpoint, or the engine's `scene-failed` | the controller stamps `failed-at` and keeps the pod for the failure cooldown, then deletes it and replaces it while the room has players |
| 143 | SIGTERM, SIGINT or a terminating pod's refused renewal | restarted by the kubelet if the pod remains active |

On a planned stop of an added scene the supervisor waits up to 65 s for removal as described below.
For other terminal outcomes it drains output for at most 2 s to export the last log lines.
A pod in phase `Failed` (evicted included)
is handled like exit 78, and so is a stuck pod: created more than
`MULTIPLAYER_STUCK_AFTER_SECS` (300) ago and still `Pending`, or with a container waiting
on an image pull or a container-create error. Once stamped, the stamp decides, whatever the
supervisor exits with later. During the cooldown a supervisor the kubelet restarts gets 409
`terminating` on its first request and exits 78 again, spaced by CrashLoopBackOff, until the
controller deletes the pod. Before the stamp lands, a restarted supervisor can still obtain
credentials and run the scene briefly. The kubelet's CrashLoopBackOff spaces container restarts,
up to 5 minutes, and never fails a pod. The supervisor's `/health/live` answers 503 once its
control loop has not beaten for 30 s, and the controller sets a liveness probe on it.

**Rate limits.** Per pod UID, in each controller replica: a token bucket of 12 requests, refilled
one every 5 s. Per kind, at most one storage delegation every 30 s and one credits delegation every
25 s. A renewal asked sooner gets the delegation already minted when it still has more than
5 minutes left, otherwise `429`. Per caller address, a cache miss that needs a TokenReview is
limited to 6 a minute; this assumes the controller sees each pod's own address (a plain ClusterIP
service, no SNAT).

## Engine control channel additions

**Bridge.** The engine and supervisor containers share an `emptyDir` holding two FIFOs, `ctl.in`
and `ctl.out`. The engine container runs
`sh -c 'exec headless "$@" <ctl.in >ctl.out'` with its `--orchestrated` arguments, so the
protocol below is unchanged on the engine's stdin and stdout. The supervisor runs as a native
sidecar (an init container that keeps running) and creates the FIFOs; its startup probe,
`/health/started`, answers 200 once they exist, so the engine container starts only after that.
Both containers run with the same UID and `fsGroup`. The supervisor opens the FIFOs with
`O_NOFOLLOW`, refuses a path that is not a FIFO, and opens them once per engine incarnation; the
engine's stdout reaching EOF ends that incarnation. Closing `ctl.in` when the supervisor exits is
EOF on the engine's stdin, and the engine exits. The supervisor is ready only once it has sent
`add-scene` and the engine has then reported `scene-live`.

The existing protocol (`rendering/bevy-explorer/source/src/bin/headless.rs`): one JSON command
per stdin line; control events on stdout as `@bevy-ctl {json}`; scene logs as `@scene-log`;
stats as `@scene-stats`. These additions follow the storage delegation commands.

**Closing an occupied scene.** A superseded renewal sends
`{"type":"remove-scene","sceneId":"<hash>","reason":"redeploy"}`.
Omitting `reason` requests immediate removal. The supervisor stops renewing credentials,
drops readiness and waits up to two seconds for delivery. It retries a full command queue
within that budget. Only a confirmed write with a reason starts the extended wait for
the matching `scene-removed` acknowledgement or engine exit.

Kubernetes normally signals the engine before its native sidecar. A SIGTERM causes the
engine to emit `{"type":"shutdown-requested"}` on the control stream. After sending
`add-scene`, the supervisor handles this event once per engine incarnation. It checks
the deletion budget through the existing authenticated mint endpoint.
It sends `{"v":1,"engineStart":0,"want":[],"shutdownBudget":true}` with
the current restart count. The empty list is required for this request and makes older
controllers reject it. The controller verifies the pod's namespace, UID, `managed-by`
label and deletion timestamp. The response `{"v":1,"longShutdown":true}` contains no credentials.
Long shutdown requires an allowed realm, its canonical room and no valid `failed-at` stamp.
Both the deletion grace and time remaining must be at least 75 seconds to allow for
command delivery, the removal wait and the final telemetry flush.

A positive result sends `remove-scene` with reason `shutdown`. A false result requests
immediate removal. A refusal or lookup failure leaves the engine to handle its own signal,
so an engine event alone cannot authorize a stop. The lookup has a one-second timeout.
A terminating renewal also checks the deletion budget. Without confirmation it requests
immediate removal, as does a signal sent directly to the supervisor.

If the realm is revoked during a drain, the next successful reconciliation
requests a 15 s grace period when more than 15 s remain. The request checks
the pod UID and resource version. The controller also checks for a valid
`failed-at` stamp from before deletion, which already rules out a long warning.
It skips failure detection for deleting pods. Changes in placement or room
freshness alone do not shorten an ongoing drain.

Shortening the grace period does not update the countdown players received.
Kubernetes can kill the engine with SIGKILL within 2–15 s of the change.
An engine still waiting for the original deadline can therefore exit without
emitting `scene-removed` or flushing telemetry.

The engine waits up to two seconds after observing SIGTERM for the supervisor's
response. If none arrives, it removes the scene immediately, releasing delegations,
grants and Credits without a closing window. The first notice fixes
a monotonic deadline. The initial warning requires a connected LiveKit room with
players. A confirmed closing scene can survive a temporary reconnect while
players remain, up to the same deadline. Pulse-only participants cannot keep
the scene open after the last such player leaves.

The 90 s pod limit allows time for the 60 s notice, the
supervisor's 65 s wait and cleanup. Only supersession uses the full limit among
controller deletions. Revocation, failure recovery and empty-room cleanup retain a
15 s deletion limit.

The host puts `serverClosing` on the closing scene's local `sendBinary` response.
It contains `reason` and `deadlineMs`, the estimated Unix deadline in milliseconds.
The authoritative SDK relays the notice to players. A shorter infrastructure deadline,
credential expiry, a broken room connection or a crash can cut the window short.

**`starting` event, new field.** `{"type":"starting","realm":…,"address":"0x…"}`. `address` is the
engine's guest session address, which signs its Pulse auth chain. It is emitted before the engine
reads its first command.

**`scene-host-sandbox` event.** After `starting`, engines using `on` or `require` report the
requested `mode`, Landlock status (`landlock`) and booleans `seccomp` and `noNewPrivs`.
The supervisor logs the first valid report per engine incarnation and increments
`scene_supervisor_sandbox_reports_total` on its local `/metrics` endpoint. It maps unknown Landlock
strings to `other` in both outputs and rejects missing or non-string statuses. The engine
enforces the policy before startup. Its report is diagnostic only and cannot change readiness
or minting.
Older engines and engines running with the sandbox off can omit this event.

**`add-scene`, new optional fields.**

```json
{
  "type": "add-scene",
  "sceneId": "<hash>", "urn": "<urn>", "realm": "<realm>",
  "adapter": "livekit:wss://…",
  "storageDelegation": "<base64>",
  "creditsAssignment": "<execution id>:<engineStart>",
  "creditsDelegation": "<base64>",
  "pulseGrant": { "payload": "<grant text>", "signature": "0x…" }
}
```

**Engine arguments.** The scene pod starts the engine with `--orchestrated --require-pulse-grant`,
`--scene-threads` (`MULTIPLAYER_SCENE_THREADS`, 2), `--compute-threads`
(`MULTIPLAYER_COMPUTE_THREADS`, 1), `--realm` and the service overrides:

- `--realm` is the node's Genesis City realm: `MULTIPLAYER_GENESIS_ABOUT_URL` without `/about`.
  Unset, that URL is the content URL's node (`<node>/content` → `<node>/about`). A URL that does
  not end in `/about` stops the controller at startup. That realm lists no scenes and the engine
  loads none by distance; it only stops the engine from falling back to `localhost:8000` for its
  content and signed-fetch metadata.
- `MULTIPLAYER_ENGINE_SERVICE_URLS`, `service=value` joined by commas, becomes one
  `--<service> <value>` each. `base-domain=<domain>` is passed as `--base-domain` and composes
  every service not listed as `<sub>.<domain>`. Without it, a service not listed is a
  `decentraland.org` host, and the controller warns at startup.

With `--require-pulse-grant`, `pulseGrant` is required: without it the engine opens no listener
session and emits `{"type":"error","scene":…,"error":"pulse grant missing"}`, and the listener
announces only the scene its grant covers. Without the flag the engine ignores `pulseGrant` and
listens as before. Re-sending `add-scene` for a running scene to re-dial its room keeps the
credits assignment and grant unless the command carries new ones.

**Credits renewal.** It mirrors storage: the engine emits
`{"type":"credits-delegation-request","scene":"<hash>","assignment":"<id>"}` 5 minutes before
expiry, at most once per 30 s. The supervisor answers
`{"type":"credits-delegation-response","sceneId":"<hash>","assignment":"<id>","delegation":"<base64>"}`.
The engine emits `credits-delegation-set` when it stores the claim. It stores nothing and emits
`error` on a claim that fails its checks, on a response for another assignment, and on an
`add-scene` with a `creditsDelegation` and no `creditsAssignment`. It stores nothing and emits
nothing for a valid claim of the current assignment that a later one has overtaken.

**Pulse grant renewal.** Pulse ends a granted session once its grant has expired (below). Whenever
the grant the engine carries expires within 5 minutes, before dialling and while connected, the
engine emits `{"type":"pulse-grant-request","scene":"<hash>"}`, at most once per 30 s. The
supervisor answers
`{"type":"pulse-grant-response","sceneId":"<hash>","grant":{"payload":…,"signature":…}}`. A new
grant that arrives while the listener is connected makes it reconnect with that grant at once,
before Pulse ends the old session.
When Pulse refuses a grant (disconnect 20), the engine emits
`{"type":"pulse-grant-rejected","scene":"<hash>"}` and discards the grant it sent. If a newer
grant arrived meanwhile, the engine keeps it and dials with it without asking again. Otherwise it
asks for a new one, repeating the request every 30 s until one arrives. When the next grant is
refused too, before Pulse accepted any, whether it was asked for or already held, the engine emits
`scene-broken` and stops asking for that scene. A listener that needs a grant never stops for good
on reason 20: it waits for the next grant.

The engine answers a `pulse-grant-response` it cannot use with
`{"type":"error","scene":…,"error":…}`: one with no `sceneId` or no `grant`, one for a scene it
does not host, one sent without `--require-pulse-grant`, and a grant whose `Expiration` it cannot
read. An `add-scene` whose `pulseGrant` has an unreadable `Expiration` gets the same error, and
that grant is not stored.

## Pulse scene-listener grant

The scope a scene listener may observe, signed by the authoritative key and bound to one engine
session address. Pulse verifies it and pins it for the session.

**Payload.** UTF-8 text, `\n`-separated lines, in this order, with no trailing newline:

```
Decentraland scene listener grant
Version: 1
Realm: <realm>
SceneId: <entity hash>
Session: <engine address, 0x-prefixed lowercase hex>
Rects: <x1,y1,x2,y2;x1,y1,x2,y2;…>
Expiration: <RFC 3339, UTC>
```

- `Realm` is the realm string exactly as that realm's `/about` reports it, the string Pulse
  partitions players on. Pulse compares it exactly; case is not folded.
- The controller refuses to sign a grant whose `Realm` or `SceneId` contains a line break, so
  neither can add a line to the signed text.
- `Rects` lists the scene's parcels (where the server holds it, as above) as inclusive
  rectangles: non-overlapping, sorted by `x1` then `y1`, `x1 <= x2` and `y1 <= y2`. Build them
  the way the engine splits a scene's parcels: take the parcels in `(x, y)` order; from each
  parcel not yet covered, extend `y2` while the next parcel up is uncovered, then extend `x2` one
  whole column at a time while every parcel of the next column from `y1` to `y2` is uncovered.
  Pulse does not price their area against `PULSE_SCENE_LISTENER_MAX_PARCELS`; the map bounds it
  (99,534 parcels). The largest hosted scene is the controller's own
  `MULTIPLAYER_MAX_SCENE_PARCELS` (default 4096).
- The payload is at most 1536 bytes, which keeps the handshake inside Pulse's 4096-byte
  message. Pulse refuses a larger grant with disconnect reason 20. A scene of about 3,500 parcels
  in an irregular shape takes 53 rectangles and about 920 bytes.
- Every parcel lies on Pulse's map, x −152 to 165 and y −152 to 160; the controller does not
  host a scene with a parcel off it.

**Signature.** EIP-191 `personal_sign` over the payload bytes by the authoritative key, as
`0x`-prefixed 65-byte hex. Pulse recovers the signer and requires it to equal
`AUTHORITATIVE_SERVER_ADDRESS`. Pulse refuses an `Expiration` more than 60 minutes and 30 s
ahead of its clock, or more than 30 s behind it. The grant carries no issue time, so this bounds
how long a grant stays usable from the moment Pulse sees it, not how long ago it was signed.

The controller issues grants with a 55-minute lifetime, under that ceiling with room for
clock skew. It refuses to start a pod whose grant payload would exceed 1536 bytes.

**Expiry.** Pulse ends a granted session with `AuthFailed` (3) once its clock passes the grant's
`Expiration` plus 30 s. Clients redial on 3; the engine has normally reconnected with a renewed
grant before that.

**Binding.** Pulse admits the listener only when the address that signed the handshake's
`auth_chain` equals `Session`. Every pod's engine has its own guest address, so pods never collide
on Pulse's per-signer session key. A grant copied to another pod fails that check. The
authoritative key signs grants and also listens as the shared scene host, without one (below).

**Proto.** A new message and field in `library/protocol/proto/decentraland/pulse/pulse_client.proto`:

```proto
message SceneListenerGrant {
  string payload = 1;
  string signature = 2;
}

message SceneListenerHandshakeRequest {
  bytes auth_chain = 1;
  repeated SceneListenerAoi aoi = 2;
  reserved 3;
  uint32 protocol_features = 4;
  SceneListenerGrant grant = 5;
}
```

Field 3 is `reserved`. `SceneListenerGrant` and field 5 exist only in dcl-one, not in upstream
`decentraland/protocol`.

**Scope rules.**
- Handshake: the AoI must name exactly the grant's realm, and every parcel rectangle must lie
  inside the grant's rectangles. Otherwise Pulse refuses the session with disconnect reason 20.
- `SceneListenerUpdate`: the update is validated as sent (otherwise disconnect 19). Rectangles
  outside the grant are then clipped to it; parcels named by more than one rectangle are
  observed once; the update is applied and `pulse_scene_listener_aoi_clipped_total` counts it;
  an update clipped to nothing leaves the listener observing nothing.
- `PULSE_SCENE_LISTENER_MAX_PARCELS` does not apply to a granted listener: the authoritative key
  signed its grant, so it gets the authoritative host's exemption, on handshakes and updates, for
  an encoded AoI up to 4096 bytes. Its grant bounds it instead: a handshake or update whose
  rectangles cover more granted parcels than the grant names, overlaps counted per rectangle, is
  refused with disconnect 19. Disjoint rectangles never do, and clipping and expansion work stay
  within the grant's area, at most the map's 99,534 parcels per message. A larger encoded AoI is
  priced against the budget like anyone else's, as it is for the host.

The engine announces its scene's exact parcels as disjoint rectangles, so a one-scene listener's
AoI is the grant's rectangles. It never announces a granted scene as a bounding box, which the
grant would refuse. A grant of at most 1536 bytes encodes as an AoI well under 4096 bytes.

**Disconnect reasons.** `SceneListenerGrantRejected = 20` in
`comms::pulse::hardening::DisconnectReason` covers a presented grant that is malformed, expired,
wrongly signed, wrongly bound or too large, and an out-of-scope handshake. The engine treats it as
terminal for that grant: it never retries with the same grant, and dials again once a new grant
arrives. A listener that presents no grant and is not a configured listener (below) is refused
with `AuthFailed` (3).

**Configured listeners.** `AUTHORITATIVE_SERVER_ADDRESS` signs grants and is also admitted as a
listener itself, without a grant: it is the shared scene host, unscoped and exempt from the
parcel budget up to a 4096-byte encoded AoI, as a granted listener is.
`PULSE_SCENE_LISTENER_WALLETS` lists further wallets admitted without a grant, unscoped and
within the parcel budget. Pulse matches both on the wallet that roots the handshake's
`auth_chain`. A grant presented by a configured listener is ignored:
it neither scopes nor refuses the session, and gives it no expiry. A pod's engine signs with its
own guest wallet, which is never configured, so it is admitted only by its grant.

## Telemetry export

Supervisor → collector, OTLP over HTTP with the protobuf JSON encoding (`/v1/logs`,
`/v1/metrics`). Log exports are retried on 429, 502, 503, 504 and connection errors within the
export deadline; metric exports are sent once. The supervisor authenticates with a second
projected service account token (audience `scene-telemetry`, at most 10 minutes). The collector
verifies the token as an OIDC token (signature against the cluster's issuer keys, audience,
expiry), finds the pod by the request's source address, and requires the token's pod UID to match
that pod. It does not call TokenReview, so a deleted pod's token stays valid until it expires: at
most 10 minutes, since projected tokens last 600 s.

The supervisor sets the resource attributes `dcl.scene.key`, `dcl.scene.entity_id`,
`dcl.execution.id`, `dcl.realm` and `dcl.scene.base_parcel` from the pod's annotations. The
collector reads the annotations for the sending pod and overwrites the scene key, realm, base
parcel, entity hash and execution id on every record. Record shape and metric names follow the
legacy telemetry schema, with one addition: every log and stats record carries
`dcl.engine.start`, the engine run's `engineStart`, so records stay unique across engine
restarts. The store keeps the legacy tables plus an `InsertedAt` column, which the insights
service's tail reads in insertion order.

Bounds in the supervisor: scene logs are rate limited per scene (`SCENE_LOG_RATE_LINES_PER_SECOND`
at most 1,000, `SCENE_LOG_BURST_LINES` at most 5,000, `SCENE_LOG_RATE_BYTES_PER_SECOND` at most
512 KiB, `SCENE_LOG_BURST_BYTES` at most 4 MiB). It keeps at most one stats snapshot per 5 s
(dropped ones count in `telemetry_metric_snapshots_dropped_total{reason="rate_limit"}`), at most
360 pending, and exports at most 20 per request.

**Controller lifecycle logs.** Configure `MULTIPLAYER_LIFECYCLE_LOGS_URL` (full OTLP HTTP
`/v1/logs` URL) and `MULTIPLAYER_LIFECYCLE_TOKEN_PATH` together. Leave both unset to disable
export. Use a separate listener restricted to the controller. For each POST the controller
rereads its projected token (audience `scene-telemetry`). The collector verifies it and matches
the token's pod UID to the controller pod at the connection's source address. The controller
supplies the scene and execution attributes from its assignment, so it can describe a scene
pod that has already stopped. Scene pods must have no access to this listener.

A successful creation, failure stamp or controller-initiated deletion triggers a log for the
affected execution. Drains, evictions and manual deletes can leave no final record.
To report a restart, one replica first patches `logged-restarts` using the observed resource
version. On a timeout, transport error or 5xx response, it reads the pod once with a
one-second timeout. It sends the summary only if the pod UID and counts match and
Kubernetes still attributes the annotation to that attempt's unique field manager.
If ownership cannot be confirmed, the summary can be lost. The counter
`multiplayer_restart_claims_unconfirmed_total` includes races another replica won.

Several restarts between passes yield one summary with the latest known exit cause.
The first observation can include restarts since pod creation. A summary with only normal
exits uses INFO. The service instance ID is the pod name, matching the supervisor.
Records use source `engine`, a fresh event UUID and a fixed `[scene controller]` prefix.
They contain no Kubernetes status messages or credentials. The prefix is a search aid.

Each replica queues up to 128 records and sends each once with a three-second HTTP timeout.
Each replica tracks up to 128 restart claims, including claims in backoff. It stops
accepting new restart claims when the record queue is at least half full.
If token preparation fails, the replica waits ten seconds before retrying a restart
for that pod. A missing pod (404) or a conflict (409) releases the claim immediately.
For any other refusal or an unconfirmed claim after a timeout, transport error or 5xx
response, the replica waits one minute before retrying for that pod.
At shutdown, exports may drain for up to ten seconds while in-flight mints finish.
If the token is unavailable, start, stop and failure records are dropped without retry.
Missing observations, queue saturation, interruptions after claiming a report, collector
failures and the shared per-scene daily log quota can leave gaps. Hosting continues if export
fails. Before enabling export, deploy a collector that persists quota usage across scene
and collector restarts.
