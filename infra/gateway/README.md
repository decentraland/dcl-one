# Gateway

Nginx public entry for APIs and Sites (routing source).

On the apex, a top-level browser navigation to an unclaimed page receives the Sites illustration at `/errors/404.html` with HTTP 404. The gateway offers this representation to Catalyst on its catch-all only (`GET` or `HEAD`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`). Catalyst selects it from the unmatched-route handler. A registered API resource keeps its response, including its own 404. Service hosts, API namespaces, file requests and fetches keep their original representations. The gateway reserves the configured node routes and literal aliases automatically. Add any other bare Catalyst namespace to `APEX_API_ROOTS`. The integrated API image carries the self-contained document from the same Sites build. Catalyst serves the bytes directly on an eligible route miss. Updating either image first, restoring an earlier version, or running a standalone node without the file preserves a native 404.

The exact `/places/place?position=...` and `/places/world?name=...` endpoints, including their trailing-slash forms, stay backend social cards; `/places/place/<position>`, `/places/world/<name>` and their `.data` requests go to Sites, and the JSON catalogue stays under `/places/api`.

The exact `/events/assets/event-default.webp` path serves Catalyst's bundled event image. Event uploads and mirrored posters use the node's `PUBLIC_URL` plus the `/events-assets-099ac00` mount. `EVENTS_BASE_URL` selects the website base for sitemaps and Slack links. Both legacy bases use the bundled World-event default, and a custom base supplies its own at `/images/event-default.jpg`.

On `island` and `journey`, set `PUBLIC_URL` to the gateway that serves Sites. Event notification page links then use `PUBLIC_URL` and travel links use `PUBLIC_URL/jump`. See the [event deployment settings](../../services/catalyst/docs/events.md#public-urls-and-image-paths) for overrides and the published link policy.

## Event poster conversion

A native player requests an event poster through `/metamorph-api/convert` without a width. For the configured node's poster mounts, its bundled default and the canonical event bucket, JPEG and PNG sources retain their original bytes on the first and repeat requests. WebP and GIF sources produce a still image with a longest side of up to 960 pixels. Opaque stills use JPEG. Stills with transparency use PNG and are resized once more to fit within 640 × 640 pixels if the first PNG exceeds 2 MiB. Other image formats, including AVIF, return HTTP 415 on this native route.

The browser converter `/media/convert` accepts an explicit width of 80, 160, 320, 640 or 960. Direct asset requests return the original artwork.

Set `node_base` to the public node URL, including any deployment prefix. These examples inspect the response headers for the same bundled poster.

```sh
node_base=https://node.example.org
poster="$node_base/events/assets/event-default.webp"

# Native player's final raster
curl --head --get --data-urlencode "url=$poster" "$node_base/metamorph-api/convert"

# Browser's 640-pixel thumbnail
curl --head --get --data-urlencode "url=$poster" --data-urlencode 'width=640' "$node_base/media/convert"
```

The node's remote-source policy applies to both requests. A restricted node may return 403. A saturated thumbnail queue returns 503 with `Retry-After: 1`. Successes advertise a one-day public cache lifetime. When checking a change of representation, compare a previously requested native URL with a fresh one. A CDN or player can serve a cached copy until its one-day freshness lifetime expires. If an immediate refresh is required, invalidate the affected native conversion URLs at the edge and check the player cache separately. [Event poster decision](../../docs/adr/2026-11-24-event-poster-raster-delivery.md)

## Gateway operations

Referral quotas, the `POST /entities` burst limit and daily quota, the
`/auth-api` pending sign-in caps, the `/contents` rate limit and the budget of
contract-wallet signature checks use the backend TCP peer by default. Configure
`HTTP_TRUSTED_PROXY_CIDRS` on the API process with the direct backend proxy
networks (the gateway's container network), and ensure those proxies overwrite
a single valid `X-Real-IP`. An
empty setting trusts no forwarded header (only a loopback peer may name the
client to the other per-client limits and IP bindings) and therefore buckets
traffic behind a non-loopback gateway under that gateway's peer address: every
deployer then shares one deploy limit. For an untrusted private or loopback
peer, the contract-wallet budget counts nothing, and `/auth-api` skips its
per-network cap and keeps only its global cap. The API also reads
`x-original-path` only from a trusted peer, so behind an unlisted gateway every
signed request on a path the gateway rewrote is refused with 401. The API logs
one warning when an untrusted private peer forwards `X-Real-IP` and one when it
forwards `x-original-path`. Sign-ins, deployments, place reports and the
transaction relay share two more, for a request whose address names no one
client: one for an unlisted private or loopback peer, one for a trusted proxy
that sends no public `X-Real-IP`. Each process logs each of them once, so one
line can stand for all four. When a trusted peer's `X-Real-IP` is missing or
malformed, a referral is refused with 400, sign-ins, deployments and `/contents`
count against the peer, and place reports and the relay skip their per-client
limit. This API-side setting is separate from
`GATEWAY_TRUSTED_PROXY_CIDRS`, which controls the gateway's upstream CDN trust.
Verify the deployed trust chain and client bucket separation before cutover:
without it every client behind the gateway shares one `/contents` budget
(1000 requests a minute by default) and gets 429s past it.

Place reports count against the reporter's wallet and, when its address names
one client (a trusted proxy's `X-Real-IP` or a public peer), its network. Behind
an unlisted private gateway only the wallet limit applies, and fresh wallets cost
nothing, so set `HTTP_TRUSTED_PROXY_CIDRS` to keep the per-network report limit.

The token metadata resolver (`/opensea`) asks outside the node for at most 64
tokens at once per process, 21 of them for one client network by the same rule
and 32 for the networks of one IPv6 /48. Of the 64 MiB of their documents that
it stores in a day, 8 MiB are for one IPv4 address or IPv6 /48; past that it
serves them and stores none. Set `HTTP_TRUSTED_PROXY_CIDRS` so that it knows the
networks.

The transaction relay's per-client burst limit (`RATE_LIMIT_MAX_REQUESTS` per
`RATE_LIMIT_WINDOW_MS`, 30 a minute by default) applies the same rule: only a
public peer or a trusted proxy's public `X-Real-IP` names a client. Behind an
unlisted private gateway, without a peer address, or when the trusted proxy
forwards no public address, relay requests get no burst limit and only the per-wallet daily quota applies.
The shared warning above names `HTTP_TRUSTED_PROXY_CIDRS`; a request without a peer address logs none.

The relay groups IPv6 addresses by /64. Five /64s under one /48 can
each use 30 requests in the same minute. A shared cap of 120 would
deny 30 of those 150 requests even when every network stays within
its allowance. Tips have separate source budgets of 120 per /64 and 480
per /48 per minute. Place reports, trade creation and Archipelago
socket limits use /64 keys.

The JSON-RPC relay (`/rpc`) gives one client, an IPv4 address or an IPv6
/64, 8 MiB of the requests in flight and 256 WebSockets in each process;
the /64s of one /48 have twice that together. An address that names no one
client has no such share: only the limits for everybody apply.

When a CDN forwards traffic through a load balancer to the gateway,
list both trusted hops in `GATEWAY_TRUSTED_PROXY_CIDRS`.
Nginx reads `X-Forwarded-For` recursively and writes the selected
address to `X-Real-IP`. Check that the CDN preserves IPv6 in the
forwarded chain and that the load balancer appends its peer. A
separate CDN header is unnecessary when this chain is intact.

Set `PUBLIC_URL` to the externally reachable node base URL, including its port and any deployment prefix. Without it, event responses use root-relative paths for local posters and the bundled default. Notices need a public base to include the bundled image. See [event client and deployment guidance](../../services/catalyst/docs/events.md).

```sh
nix build .#image-gateway --out-link .cache/gateway-image
docker load --input .cache/gateway-image
python3 infra/gateway/smoke.py --revision "$(git rev-parse HEAD)" --arch amd64   # or arm64
docker run --rm --network dcl-one --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,size=512m -p 8080:8080 -e GATEWAY_DOMAIN=example.org \
  quay.io/decentraland/dcl-one-gateway:main
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `GATEWAY_DOMAIN` | `localhost` | Base domain. Give the API the same value when it is not the `PUBLIC_URL` host or a subdomain of it |
| `GATEWAY_HOST_ALIASES` | empty | Extra apex hosts. Give the API the same value: with a public `PUBLIC_URL` it refuses scene requests signed for a realm host it does not know ([worlds compatibility](../../services/catalyst/docs/worlds-compatibility.md)) |
| `GATEWAY_APIS_UPSTREAMS` | `apis:5210` | API destinations. Requests are spread over them, except `/auth-api/socket.io` and `/social-rpc`, which reach one of them by client address |
| `GATEWAY_ACTIVE_READINESS` | `false` | Probe individually addressable Catalyst processes and use only admitted addresses in the full gateway |
| `GATEWAY_HEADLESS_APIS` | `false` | Discover the API and connector pods of one headless Service. Requires active readiness and a separate presenter |
| `GATEWAY_WORKER_DRAIN_SECONDS` | `600` | Maximum time for old nginx workers to finish requests after an active membership change |
| `GATEWAY_SITES_UPSTREAMS` | `sites:5212` | Sites destinations |
| `GATEWAY_PRIMARY_UPSTREAMS` | empty | One API process serving Cast presentations. Also handles connector sockets unless overridden. Falls back to the API pool when unset, so set it when running multiple API processes |
| `GATEWAY_CONNECTOR_UPSTREAMS` | empty | One filtered service or two stable connector candidates (`host:port`). Requires a separate primary setting. Available on the full gateway only |
| `GATEWAY_DNS_VALID_SECONDS` | `10` | Positive integer seconds for nginx to cache upstream DNS answers |
| `GATEWAY_CAST_DNS_GRACE_SECONDS` | `60` | Positive integer seconds an active gateway may keep probing a cached Cast primary during temporary DNS failures |
| `GATEWAY_SCENE_INSIGHTS_UPSTREAMS` | empty | Scene insights API destinations (its port 5000); empty leaves `/multiplayer-scenes-insights-service/` and its host unrouted |
| `GATEWAY_ADMIN_CIDRS` | empty | Operator networks; empty denies all |
| `GATEWAY_TRUSTED_PROXY_CIDRS` | empty | Proxies trusted for client IP and scheme |
| `GATEWAY_READ_RATE` | `100` | Requests per second per client outside the content, storage, worlds and deploy zones |
| `GATEWAY_READ_BURST` | `300` | Burst allowed above `GATEWAY_READ_RATE` (a web explorer boot is ~150 requests in its first second) |
| `GATEWAY_TRUSTED_SYNC_PEER_IPS` | empty | Sync peers exempt from the `read` and `content` request limits; list the API's `TRUSTED_SYNC_PEER_IPS` |
| `GATEWAY_STORAGE_TRUSTED_CIDRS` | empty | Client networks (such as scene-host egress) with a higher, bounded storage budget |
| `GATEWAY_RESOLVERS` | resolv.conf | DNS servers |
| `GATEWAY_STORAGE_ROOT` | empty | Legacy root: serves its `contents` child after an API redirect |
| `GATEWAY_CONTENT_DIR` | `<GATEWAY_STORAGE_ROOT>/contents` when set | Content tree mounted read-only; API sets `STORAGE_X_ACCEL_BASE=/__protected_storage` |
| `GATEWAY_MODE` | empty | Empty renders the full gateway; `scene-storage` renders only [scene storage](#scene-storage-mode). Any other value fails at startup |

### Active readiness

Keep the default when service discovery already filters by readiness. For
two individually addressable replicas, configure each gateway identically.
Choose one Cast primary. Both connector candidates must support the leased
role described below.

```sh
GATEWAY_ACTIVE_READINESS=true
GATEWAY_APIS_UPSTREAMS=api-a:5210,api-b:5210
GATEWAY_PRIMARY_UPSTREAMS=api-a:5210
GATEWAY_CONNECTOR_UPSTREAMS=api-a:5210,api-b:5210
```

Use a literal IP or a stable name for each process.
A load-balanced service address could send a probe and a request to
different processes. The supervisor uses the container's system resolver
and pins traffic to the address it probed. It accepts one address per
family and prefers IPv4 when both are present. If the name disappears or
returns multiple distinct addresses in one family, the supervisor logs
the exclusion and drops the address. During a slow lookup or a temporary
resolver failure, it keeps probing the last address. Cast accepts a lookup
from the current sampling round or a cached answer no older than
`GATEWAY_CAST_DNS_GRACE_SECONDS` (default 60). An expired cached answer
withdraws only Cast at the next membership update, even
when a single API serves all roles. A changed address
must qualify before it can receive traffic.
Use at most 32 distinct destinations across these three settings.
Sites and scene insights continue to use nginx DNS and passive failover.

- Use `/_gateway/healthz` for gateway liveness. `/_gateway/ready` returns 200
  while this gateway can reach an API for ordinary requests or for the
  [storage-independent routes](#rolling-pods-with-a-headless-service). It returns
  503 before the first two passing checks and once no API is admitted, so a
  gateway that alone loses DNS or its network fails it. A storage failure
  shared by every API does not. With several gateways behind a load
  balancer, use it as the target check. Behind a single gateway, a failing
  target check also removes the path to the connector.
- The API and Cast pools require `/health/ready`. Socket.IO and Social RPC
  keep their client affinity across the eligible API addresses. The three
  connector paths use only `/health/connector`. Without an explicit connector
  list the gateway probes the primary or, for a single API, that process.
  A non-200 response or a refused connection removes the address for
  that role on the first check. Two consecutive timeouts also remove it.
  Admission takes two consecutive passes. A route without an eligible
  process returns 503.
- The gateway also reads `/health`. After two consecutive diagnostic failures
  it prefers API peers with working PostgreSQL and, when configured, NATS.
  Two consecutive passes end that preference. If every ready replica has
  failing diagnostics, all HTTP-ready processes remain eligible. Cast stays
  on its single primary. These probes never trigger process restarts.
- Sampling rounds start at most once per second. Each round waits up to
  one second for DNS and 2.5 seconds for HTTP checks. The first connector
  must pass in two regular rounds. During handoff, if the old owner is
  gone and exactly one candidate passes for the first time, the gateway
  checks that candidate's `/health/connector` again. It waits up to 250 ms
  within the same HTTP budget. Two successful HTTP requests can switch
  owners in one reload. Catalyst rechecks the listener, restart and broker
  state on each request. It can reuse a positive lease generation check for
  200 ms. Registration verifies the generation again under lock.
- If the extra check fails or times out, the candidate needs two regular
  passes. A refusal in a regular round lets the gateway try the extra
  check again on a later handoff. Late replies cannot qualify a candidate.
  API, Cast and diagnostic checks keep their usual cadence.
- A connection to an API, Sites or scene insights process must open within two
  seconds. That leaves time for one TCP retransmission when a node vanishes.
  An API request then gets 504 and is never sent to another process. Sites and
  scene insights requests try their other addresses first, if any.
- The supervisor applies the latest membership through graceful nginx reloads
  at least two seconds apart. When the only change adds peers to pools that
  can still serve traffic, it waits at least ten seconds after the last
  reload. Sampling continues during both intervals. A sample that leaves
  every pool unchanged causes no reload.
- Buffered POST, PUT, PATCH and DELETE requests to the ordinary API pool
  select a replica after the gateway has received the entire body. The
  receiving worker applies the public route, limits and trusted headers.
  It then opens a fresh connection to a private nginx Unix socket. A
  serving worker forwards the body directly to an admitted replica, or
  returns 503 when the API pool is empty. Keep
  `/tmp/gateway` private to the gateway user (mode 0700). Content
  deployments and Builder videos stream directly to the original replica.
  Connector, Cast and client-affinity routes retain their own selection.
- Budget four connection slots per dispatched write across the workers
  (client, both ends of the Unix connection and upstream). A worker has
  16,384 slots, which it shares with open WebSockets, idle connections and
  other requests, and may open 32,768 files, so that upload files and logs
  have room beside the sockets. A full socket backlog can return 502. Each private dispatch logs the HTTP method,
  upstream address, status, upstream response time and public request ID
  to stdout under `gateway dispatch`. Only the outer hop applies public
  limits and headers.
- Existing upgraded connections can finish on the old workers. The
  supervisor verifies each revision over a private socket. It warns after
  five seconds and retries for up to another five seconds. If the check
  still fails, the old workers keep serving and the supervisor reloads once
  more with the latest membership. A second failure in a row stops the
  gateway, so a configuration nginx refuses cannot stay hidden behind stale
  pools. Alert on `retrying once` in the supervisor log. A gateway whose
  first configuration fails stops at once. On SIGQUIT it waits for nginx
  to drain even during confirmation. Nginx closes remaining connections
  after `GATEWAY_WORKER_DRAIN_SECONDS`.
  Allow enough time for the longest expected upload. Clients with longer
  sessions should reconnect.
- Alert on `gateway nginx worker count high` in the supervisor log. On Linux
  with procfs available, the supervisor warns once when the nginx master's
  child count reaches eight times the startup count. It counts serving and
  draining workers together and rearms below that threshold. Check for
  flapping peers and long-lived sockets before shortening the drain time.
  If procfs is unavailable or the initial worker count is zero, the supervisor
  logs `gateway nginx worker monitoring disabled` once at startup. Use
  external worker monitoring in that case.

During rollout, send continuous reads and uniquely identifiable writes
through each gateway. Pause a Worlds deployment partway through its upload.
Withdraw A, confirm new requests go to B, then finish the upload and check
that B received it once. Restore A and repeat in reverse. Measure the
interval from withdrawal to the last new assignment under peak load,
including the overlap of serving and retiring nginx workers. Set `SERVE_DRAIN_DELAY_MS`
above it on every replica. Its default of zero provides no propagation
time. Repeat with a stopped process and a lost mount. A hard failure can
interrupt an in-flight request. Active mode sends each Catalyst request
to at most one destination, including buffered PUTs and DELETEs. Clients
can retry reads and should reconnect and re-establish
their subscriptions. Reconcile a write whose result is unknown before
resubmitting it.

When replacing an active gateway, withdraw it from the external load balancer
and send SIGQUIT to the supervisor. It reloads nginx without public listeners.
Workers receiving bodies can still dispatch writes through the private socket
while the supervisor continues checking replica readiness. After the public
workers have exited, the supervisor sends SIGQUIT to nginx. Without Linux
procfs the supervisor allows the full `GATEWAY_WORKER_DRAIN_SECONDS` interval.
The first SIGQUIT starts that deadline. Sending it again leaves the deadline
unchanged. The retiring nginx workers start their own timers at the later
reload. During that difference of a few seconds, a slow upload can finish
buffering after the supervisor closes the private dispatch listener. The
gateway can return 502 without reaching an API. Budget for probe rounds and
reload confirmation within the drain interval and allow additional time for
process exit. SIGTERM interrupts the drain.
Allow the destination API time to finish requests it has already received.

### Rolling pods with a headless Service

Use this configuration when every API pod can hold the connector lease and
the deployment replaces pods under one DNS name.

```sh
GATEWAY_ACTIVE_READINESS=true
GATEWAY_HEADLESS_APIS=true
GATEWAY_APIS_UPSTREAMS=api-peers:5210
GATEWAY_CONNECTOR_UPSTREAMS=api-peers:5210
GATEWAY_PRIMARY_UPSTREAMS=cast-presenter:5210
```

Give `api-peers` a selector for the API pods, `clusterIP: None` and
`publishNotReadyAddresses: true`. Use the pod port. Keep the ordinary
Service for clients that need HTTP-ready peers only. The gateway probes
each address directly, so a storage failure can withdraw a pod from the full API pool
while it still owns the connector. Give Cast its own single-process name
and keep it outside the selector. A virtual IP can send the probe and
the subsequent request to different pods.

The gateway sorts and deduplicates addresses and uses IPv4 when available.
Use one common address family throughout the fleet. It withdraws a missing
name or an answer with more than 31 pod addresses. New addresses need two
passing samples for each role.

During a temporary resolver failure the gateway probes every previous
address for ten seconds. For up to a minute in all, it then keeps only the
addresses that still serve: in the API pool, as the connector, or for the
requests that need no storage. One that stops serving is dropped until DNS
answers, because another program can get a stopped pod's address. An address
that failed and passed two samples again within the first ten seconds stays,
so whatever answers there can be served for up to a minute. Pods that start
meanwhile are not found, and `/_gateway/rollout` reports no release complete
after the ten seconds. After a minute without an answer every address is
withdrawn.

If the full API pool is empty, a 503 from `/health/ready` with
`X-Catalyst-Core-Ready: 1` can keep selected requests on previously ready
processes. This includes Places queries, content status and deployment
listings, auth requests, auth Socket.IO, the LiveKit webhook, server scene
adapters and the scene room listing. The same method and path
rules apply after request buffering. File downloads, uploads and
unclassified routes stay on the full pool and receive 503 when it is
empty. A plain 503, a timeout or withdrawal of the listener cannot grant
fallback. `/_gateway/ready` stays 200 while the fallback has a peer. To tell
that ordinary traffic is refused, check `/_gateway/rollout` or an ordinary
route. With one gateway, keep `/_gateway/healthz` for its own readiness and
`/_gateway/ready` for startup. A restored peer needs two full passes
to resume ordinary traffic. See the
[storage fault isolation decision](../../docs/adr/2026-12-20-storage-fault-isolation.md).

Check `GET /_gateway/rollout` separately from gateway readiness. It returns
503 during a mixed release, a surge or an incomplete pool. A 200 response
reports `commitHash` and `replicas` when all discovered APIs are admitted,
their two latest healthy reports agree on the revision and process count,
that count matches the pool size and one connector is admitted. Nginx must
also have applied those pools. Compare with the
expected image revision and deployment size. An unpublished revision
prevents verification. This check covers the API pool only.

Poll `GET /_gateway/rollout-status` to observe progress without counting
an expected wait as a load balancer error. It returns HTTP 200 and JSON.
The supervisor writes both answers to files in `/tmp/gateway`, which nginx
serves, so progress shows after each sample without a reload. If it cannot
write them, both endpoints return 503. While the check is pending, `complete`
is `false`, `commitHash` is `null` and `replicas` counts the admitted API
addresses. Require `complete: true` and compare both the commit and replica
count before accepting a release. Both endpoints set `Cache-Control: no-store`.

### Sites releases

Each Sites build names its `/assets/` files by their content, so during a
rolling release a page can ask a process of the other build for its file. The
gateway then asks up to two more processes before it answers. It retries only
`/assets/`, only `GET` and `HEAD` (other methods answer 405), and starts no
retry after five seconds. Three processes are two replicas and one surge pod;
with more, a file can still be missed while few of them have it.

This needs one address per process: point `GATEWAY_SITES_UPSTREAMS` at a
headless Service of the ready Sites pods, or list the processes. Behind one
Service address there is no other process to ask. Nginx follows the name every
`GATEWAY_DNS_VALID_SECONDS`, so keep a stopping pod serving for at least that
time plus the DNS server's own cache.

When every process lacks the file, the last 404 passes through with its headers,
`Cache-Control` included. While a listed process can't be reached, a missing
file can answer 502 or 504 instead, when that process was the last one asked.

The gateway never takes a Sites process out for failed requests, because one
odd request could then take out all of them. A request to a process that
vanished waits two seconds and goes to another, until its address leaves the name.

### Connector handoff

Before setting `GATEWAY_CONNECTOR_UPSTREAMS`, deploy Catalyst with
[leased candidate support](https://github.com/decentraland/dcl-one/pull/5112).
Set `CONNECTOR_ENABLED=true` and `CONNECTOR_ROLE_LEASED=true` on both
candidates with the same lease namespace. Verify one answers `/health/connector`
with 200 and the other refuses WebSocket upgrades with 503. A candidate can also
serve API traffic. Never use the address of a pool containing API-only replicas.

Outside headless mode, choose one of two configurations for `GATEWAY_CONNECTOR_UPSTREAMS`.

- With passive routing and role discovery, name one service that publishes only the candidate
  passing `GET /health/connector` with HTTP 200. Probe each process directly.
  Keep ordinary API readiness (`/health/ready`) independent of connector
  readiness. A pod readiness probe shared by two Services cannot express both.
- Without role discovery, name two candidates, for example
  `connector-a:5210,connector-b:5210`. Each must resolve to a single stable,
  distinct peer. In passive mode the gateway validates address syntax but
  cannot detect DNS aliases or multiple records. Both must mount the socket routes and
  compete for the same lease. A standby must answer 503 to an upgrade.
  With passive routing a plain API replica returning 404 prevents retry. Standby responses never
  quarantine the peer, so a new owner is eligible immediately. With two
  healthy peers, round robin sends roughly half of new handshakes to the
  standby first, adding a round trip to those requests.

The connector pool receives `/ws`, `/archipelago-ea-ws-connector/ws`,
`/archipelago-ea-stats/ws` and their subpaths. With passive routing a new handshake can try one
other resolved peer after a connection error, timeout or 503. The 2 second
connect timeout only covers TCP establishment. A peer that accepts TCP and
stalls before sending headers can delay retry for the full 600 second
`proxy_read_timeout`. Lowering that timeout would also shorten the idle life
of established sockets. Use readiness-filtered discovery to remove stalled
peers and bound the handshake wait in the client.

A connector whose node vanishes closes no socket. The packaged nginx closes
each socket to it once it has acknowledged nothing for 30 seconds, and the
client's socket with it, so allow about 35 seconds before clients reconnect.
A connector that is slow, withdrawn or handing over still acknowledges, so its
sockets stay, unless it reads nothing for 30 seconds while data waits. This
needs the [patched nginx](nginx-dead-upstream.patch) of the gateway image. With
another nginx those sockets last until the old worker exits, up to
`GATEWAY_WORKER_DRAIN_SECONDS`. See the
[decision](../../docs/adr/2026-12-22-dead-connector-sockets.md).

With a single destination the client must retry. Existing
connections still require client reconnection when the owner exits.
Cast uploads and slides remain pinned to `GATEWAY_PRIMARY_UPSTREAMS`.

For each active gateway process, use the timestamps on `gateway revision`
log entries. The supervisor logs each revision after nginx confirms it.
After a nonzero connector count, measure from the first `connector=0`
entry until the next nonzero count. Repeated zeros belong to the same
interval. Exclude cold starts and intervals cut short by a restart, missing
revisions or the edges of the log window. Report these durations separately
from HTTP 5xx responses on WebSocket handshakes and the time clients take
to reconnect after disconnection.

On a planned withdrawal, measure the interval from readiness loss to the
last new assignment at every gateway. Allow for probe intervals, discovery
propagation and DNS caching before closing listeners. Verify a fresh upgrade
through each socket alias on takeover and check that Cast still reaches the
same process. To revert to an unleased connector, stop all leased candidates first.
Restore the connector on the pinned primary and verify its admission before
removing the override.

### Content tree

`GATEWAY_CONTENT_DIR` selects the content tree directly, for example
`/shared/content`. It takes precedence over `GATEWAY_STORAGE_ROOT`, whose
existing `<root>/contents` layout remains the default. Mount the content tree
read-only and keep `STORAGE_X_ACCEL_BASE=/__protected_storage` on the API.
The application authorizes delivery before redirecting to that internal
location; the gateway does not probe other trees. Do not mount private item
files or report evidence beneath the content tree.

The gateway advertises `X-Storage-Cache-Handoff: 1`. After authorization
Catalyst sends the file's cache policy in `X-Storage-Cache-Control` and the
gateway applies it to a successful transfer. Without this signal Catalyst
sends ordinary `Cache-Control`, which nginx carries across the redirect.
If the gateway cannot open the file, it returns 503 with `Retry-After: 5`
and `Cache-Control: no-store`. With an API that always sends ordinary
`Cache-Control`, nginx retains that policy alongside `no-store` on errors.
Direct requests to the internal location receive 404.

With active readiness a second nginx, started by the supervisor, reads the
files. The gateway asks it over a private Unix socket in `/tmp/gateway`.
If the mount hangs, only that nginx waits for it. A new download gets the 503
above after 30 seconds, one already in progress is cut after 30 seconds, and
health checks, Sites and API requests keep working. At most 256 downloads times
the number of nginx workers can be in flight, slow clients included, and at most
128 from one address. More get the 503 at once. Each download takes two of a
worker's 16,384 connection slots and a 32 KiB buffer, so waiting downloads leave
nearly all of the slots to other requests. The supervisor restarts the file
server if it exits, and keeps trying if it can't start. Alert on `file server exited` in its log. Without active readiness the gateway's own workers read the files,
and a hung mount can block every request. Use a local disk there, or turn
off file handoff.

Check the bytes through each gateway after publication. If a
gateway reads a separately replicated copy, include that copy in the
[storage checks](../../services/catalyst/docs/storage.md)
or turn off file handoff by unsetting `STORAGE_X_ACCEL_BASE`.

- Publish only port 8080; keep APIs and Sites private; terminate TLS before it.
- Operator paths (`/admin`, `/server`, `/metabase`, telemetry admin, and an `admin` segment directly under an API mount or its `/v1` or `/api`, such as `/rpc/admin` or `/shop-api/v1/admin`, and the worlds `/worlds-content-server/gc` and `/reprocess-ab`) are gated on the normalized path; an allowed network does not authenticate.
- Never trust arbitrary client networks as proxies; a trusted proxy must set `X-Forwarded-For` and `X-Forwarded-Proto`.
- The gateway overwrites client IP, forwarding, `X-Catalyst-Admin-Gate` and `x-original-path` headers and removes `True-Client-IP`. The API reads `x-original-path` only from a loopback peer or one in `HTTP_TRUSTED_PROXY_CIDRS` and drops it from any other, so a signed request on a path the gateway rewrote is refused unless the gateway's network is listed there.
- CORS: the gateway adds `Access-Control-Allow-Origin: *` to an answer that carries none, except the builder's: under `/builder-api/` (the `builder-api.<domain>` host) and its routes the node also serves at the root (`/v1/collections`, `/v1/storage`, `/v1/thirdParties`, an address's `/v1/<address>/collections` and `/v1/<address>/items`, and the rest of the builder's `/v1` paths), the API's `CORS_ORIGIN` allow-list alone decides which origin may read the answer. `/v1/items` is among them only where no root alias claims it: the apex host's `^~ /v1/items` prefix alias sends the whole tree to `/marketplace-api`, so the builder's item reads and its file and video uploads are reached there under `/builder-api/`. An answer the gateway wrote itself, a 413, 429 or 503 that never reached the API, keeps the wildcard on the builder's paths too, so a browser reads the refusal instead of an opaque error.
- `/internal/pulse`, `/internal/message-router` and `/metrics` are not public; internal callers use the APIs' private address.
- Client affinity: `/auth-api/socket.io` and `/social-rpc` (the `rpc-social-service-ea` host included) reach one API process per client address, by a hash over `GATEWAY_APIS_UPSTREAMS`. An Engine.IO session lives in one process, and so do the Social sockets' cap per account and subscription budget, which are then the client's as with one process. Two limits: every client behind one address (a carrier NAT, an office) shares a process, and a proxy in front of the gateway that is not in `GATEWAY_TRUSTED_PROXY_CIDRS` makes every client hash alike, so one process takes them all. A change of the replica set moves some clients to another process on their next connection. With active readiness the hash is consistent, so only the clients of a process that joins or leaves move (about a third from two processes to three). Passive mode names replicas by one DNS name, which a consistent hash would treat as one process, so it uses a plain hash that moves about two thirds.
- Limits: bodies 1 MiB (content deployments 2,096, worlds deployments 360, world settings 12, world storage 529,408 bytes (the service's largest body plus slack), builder collection saves 2, item files 21 and validator verdicts 5, builder item videos 251,048,576 bytes streamed unbuffered, report evidence 5; `/_scene` is the node's and keeps the 1 MiB default); 100 r/s per client with a burst of 300 (`GATEWAY_READ_RATE`, `GATEWAY_READ_BURST`; content 100, worlds writes and admin routes 30, Segment webhooks under `/events-notifier` 300 with a burst of 600, deployments 5 with a burst of 200 for content and 4 for worlds); 10 deployment or report evidence uploads in flight per client, then 429; `%3F` in paths returns 400, except in a `/world-storage` path forwarded unrewritten.
- Request bodies are buffered in `/tmp/gateway` before the APIs see them, except content deployments and Builder videos, which stream to the APIs. With `--tmpfs /tmp` as above, that buffer is memory, and a body that does not fit fails with nginx's own 500. Size the tmpfs for the buffered uploads in flight (10 per client, worlds deployments up to 360 MiB each), or mount a disk volume at `/tmp`.
- World storage keys: a `storage.<domain>`, `world-storage.<domain>` or `gateway.<domain>/storage` request is forwarded from the path as the client sent it, under `/world-storage`, so `%2F` and `%3F` in a key reach the service; a path with dot or empty segments takes the normalized rewrite instead. The storage body cap answers the service's JSON 413.
- `/world-storage` (after host rewriting): reads 100 r/s per client (burst 400), writes also 30 r/s (burst 60). Each client address in `GATEWAY_STORAGE_TRUSTED_CIDRS` gets a separate 1000 r/s budget (burst 1000); the allowance is per address, not per CIDR, and never disables limiting. Startup rejects overlaps with `GATEWAY_TRUSTED_PROXY_CIDRS`.

A service subdomain `<sub>.<domain>` reaches the APIs under `/<sub>`, except
upstream host names served under another prefix: `abcdn` and `abgen-cdn` →
`/ab-cdn`, `asset-bundle-registry-abgen` → `/asset-bundle-registry`,
`rpc-social-service-ea` → `/social-rpc`, `market` → `/shop`, `storage` →
`/world-storage`, `comms-gatekeeper-local` → `/comms-gatekeeper`,
`dcl-name-stats` → `/worlds-content-server` (Creator Hub's `account-holdings`;
its `/should-index` has no reader left and is not served); `peer` and
`worlds` are the root. `gateway.<domain>/<sub>/...` uses the same table, and a
path already under the target prefix is not prefixed twice. On `credits`, the
paths credits-server itself serves under `/credits` (the bare `/credits`,
`/credits/packs`, `/credits/checkout`, `/credits/orders/...` and
`/credits/authorize...`) are prefixed too, since the node serves them under its
`/credits` mount. `/credits/iap/...` is prefixed the same way for parity,
though the node does not serve it yet.
Any other `/credits/...` path is taken as already prefixed: Stripe's
`/credits/webhook`, and the node's own `/credits/packs/{sku}/...`. A scene builds a service
URL from its realm base URL, so the realm hosts `worlds-content-server`,
`realm-provider` and `realm-provider-ea` leave a path under `/comms-gatekeeper/`
or `/cast-presenter-service/` unprefixed; no service of these hosts has such a path.

## Connections and memory

Each nginx worker holds up to 16,384 connections and may open 32,768 files. The
container's hard limit of open files must be at least that; Docker's default
usually is, and `--ulimit nofile=<soft>:<hard>` sets it. With a lower one the
gateway still starts, and logs `error: the hard limit of open files is` once.
nginx starts one worker for each processor of the machine, whatever the
container's share of it. A proxied request or WebSocket takes two connections,
and nginx does not spread long sockets evenly over the workers, so plan with
about half of the sum.

Size the container's memory limit from these figures, measured with eight
workers and small messages:

| | Memory |
| --- | --- |
| Idle | 70 to 80 MiB, of which 8 MiB for each worker |
| Each open WebSocket | about 32 KiB |
| Each reload while WebSockets are open | about 8 MiB for each worker, until its sockets close or the drain ends |

A reload follows each change of the ready APIs or Sites, so an update of both can
leave several generations of workers for the length of the drain. For example,
8,000 WebSockets over four generations of eight workers take about 512 MiB,
besides uploads and downloads in flight.

## Scene storage mode

With `GATEWAY_MODE=scene-storage` the image serves world storage to hosted scene
pods and nothing else. The storage service is then reached over plain HTTP
inside the cluster network. A deployment must let only scene pods reach port
8081, with network policies (the `dcl-one-infra` repository).

- Port 8081 answers any `Host`. It forwards `/values...`, `/players...` and
  `/env...` (the scene SDK's storage paths) to `GATEWAY_APIS_UPSTREAMS` under
  `/world-storage`, with the path and query as sent, so `%2F` and `%3F` in a key
  reach the service. `x-original-path` is the path as sent. Every other path,
  and a path with dot segments (`.`, `..`, `%2e`) or empty segments (`//`), gets 404.
- The client is the TCP peer. Rate and connection limits, `X-Real-IP`,
  `X-Forwarded-For` and `CF-Connecting-IP` use it; forwarded headers and
  `GATEWAY_TRUSTED_PROXY_CIDRS` are ignored. `True-Client-IP`, `Forwarded`,
  `X-Forwarded-Host` and `X-Catalyst-Admin-Gate` are removed.
- Limits per client address: 100 requests a second (burst 400), of which writes
  30 a second (burst 60), the public `/world-storage` budget; 16 connections with
  a request in progress and 4 writes in flight, then 429. The server takes 256
  requests in progress at once, then 429. Bodies are capped at 529,408 bytes, answered with
  the service's JSON 413.
- Timeouts: 10 s for request headers, the body and each write to the client,
  15 s keep-alive, 5 s to connect to the APIs and 30 s for their answer.
- A read whose connection fails is tried on another API process. A write is
  sent once, because the first process may already have applied it.
- Port 8080 serves only `/_gateway/healthz` (200) for liveness and readiness
  probes; any other path is 404. Port 8081 has no health path.
- Answers are streamed to the client and never written to disk. Only request
  bodies are buffered in `/tmp/gateway`: 256 bodies of up to 529,408 bytes,
  about 130 MiB. A 256 MiB `/tmp` leaves room for nginx's own files.
- The other settings keep their validation; `GATEWAY_SITES_UPSTREAMS` and the
  rest of the public routing are not used.

```sh
docker run --rm --network dcl-one --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,nosuid,size=256m -p 8081:8081 -e GATEWAY_MODE=scene-storage \
  quay.io/decentraland/dcl-one-gateway:main
```

## Access log

Both servers log each request to stdout in nginx's `combined` format followed by `$request_time` and
`$upstream_response_time` (seconds; `-` when no upstream was asked, a comma-separated list after a retry,
and with active readiness the API's time and the file server's separated by ` : ` for a file download).
The scene storage server logs the connection's address and `-` for the referrer and the user agent.
The public server logs the route of a Cast link only: a `-` stands for what follows `/cast/s/` and
`/cast/stream-info/`, the query string included, in the request and in the referrer.
The error log keeps nginx's own format, which names the whole request.
With active readiness enabled the public log appends `request_id=<id>`. Match this field
to the private `gateway dispatch` line to identify the API replica that handled a write.
The gateway generates the ID, replaces any client-supplied `X-Gateway-Dispatch-Id`
on the private hop and removes the header before sending the request to an API.
The private dispatch log omits the request path and query.

## Profile pictures and community support

Route the Social and Synapse hosts to this gateway and set Sites'
`PUBLIC_CATALYST_URL` to the public node origin. Both hosts preserve
`/profile-pictures/<wallet>`. The response redirects to the current
portrait or the built-in placeholder. Never cache these redirects.
The gateway does not provision DNS or certificates.

The Help page checks the public gateway's health, content, Lambdas,
Builder, Places and Events routes. The details link opens `/health`.
Set `HELP_STATUS_SERVICES` to a JSON list of objects with a unique
`name` and HTTPS `url` to override the probes. Set `HELP_STATUS_PAGE_URL`
to an HTTPS dashboard to override the details link.

For local `/discord` invites, register the site origin with hCaptcha.
Give a dedicated bot permission to create invites in the intended
Discord channel. Set these values on the Sites server only.

- `HCAPTCHA_SITEKEY` is public. Supply its matching `HCAPTCHA_SECRET`
  through the secret store.
- `DISCORD_INVITE_CHANNEL_ID` is the numeric channel ID. Mount
  `DISCORD_BOT_TOKEN` as a secret.

With `PUBLIC_CATALYST_URL`, the Discord page redirects alias hosts to
that origin before presenting a challenge. Without it, Sites uses the
request host and the scheme forwarded by the gateway. Keep Sites behind
a trusted proxy that replaces `X-Forwarded-Proto` and `X-Forwarded-For`.
Restrict access to the Sites listener to the gateway. Express accepts the
scheme from loopback and private network peers and keeps the original
`Host` for React Router's origin check.

The action for `/discord` and `/discord.data` allows a burst of five
verifications per IPv4 or IPv6 /64, restoring one every two minutes.
Solved challenges share a burst of ten Discord requests, restoring one
every twelve seconds. Exhausted budgets return HTTP 429. Configure
`CATALYST_DATABASE_URL` for shared limits. When the store is unavailable
or takes longer than 250 ms, each Sites process uses its local budget.
After 10,000 active networks, additional networks share 256 local
buckets. The database still accounts for each network separately.

Allow outbound HTTPS to `api.hcaptcha.com` and `discord.com`. The page
loads the hCaptcha widget in the browser. An accepted challenge creates
a single-use invite valid for ten minutes. Provider failures require a
new challenge. Test with a private channel before enabling public traffic.
Without the full configuration other hosts retain the public short link.
On its destination, decentraland.org, the page reports unavailability to
avoid a redirect loop.
