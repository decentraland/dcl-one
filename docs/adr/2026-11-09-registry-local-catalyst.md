# Registry API over local Catalyst data and native conversion state

- Status: Accepted; the reads without a metadata source are superseded by
  [2026-12-25](2026-12-25-registry-local-reads.md)
- Date: 2026-11-09

The Registry surface is composed under `/asset-bundle-registry` in the existing
Catalyst HTTP server. Profiles use Catalyst's shared entity lookup and profile
processing directly. The remaining Registry reads go through a gateway with
uncached source responses and a five-second cache of local denylist rows. No
Registry profile or entity response cache is added.

`POST /profiles` and `POST /profiles/metadata` share the marketplace state, content
denylist, ownership readers and profile transformations used by Lambdas. They
accept an empty `ids` array and, as the Registry, any number of ids; a request
body over 256 KiB is a 413 in the Registry's JSON error envelope. The Registry
reads precomputed rows, while each id here costs an entity read (on a read-through
node, an upstream `POST /entities/active` and a negative-cache entry) and an
ownership pass. So only ids that can name a profile, an address (`0x` and 40 hex
digits) or a `default` prefix followed by one to three ASCII digits, are looked up.
The body bounds the address population (fewer than 5,826 address strings fit),
while the accepted default namespace has 1,110 distinct spellings, including
leading-zero suffixes. Entity reads and read-through fills process at most
1,000 pointers at a time; every eligible
pointer is processed, with no total 1,000-pointer truncation.
They resolve case-insensitive pointers once and project the
processed results into Registry response shapes, in request order.
Non-profile entities and profiles without a usable avatar are omitted; an entity
missing its id, pointer or timestamp is logged and omitted. As the Registry, a
failed lookup layer is logged and answers 200 with what was found: a failed entity
read leaves out its 1000 pointers. The ownership pass runs per 128 entities.
The first failed ownership pass in a request gets one more attempt on the
same entities. This bounds the extra reader work during an outage to one
chunk per request. Any chunk that still fails is omitted. A profile whose linked
items alone the chain did not answer for keeps those its deployment was checked for. Since
these answers are 200s, each failure also counts in
`profiles_lookup_failures_total{route,layer}` for alerting. Full profiles carry the entity
timestamp as a JSON number and both answers keep the Registry's key order, as the
2026-11-05 captures `AB-1-one-known.json` and `AB-2-one-known.json` show. Snapshots and compact thumbnails point to the configured local
profile-images service; each full-profile avatar carries exactly the `face256` and
`body` snapshots, as the Registry's sanitizer writes them. The Registry projection
does not use Lambdas' profile response cache, so a subsequent read sees changes in
the local entity view.

The Explore Registry gateway selects two independent base URLs at startup.

| Base URL | Reads |
| --- | --- |
| `EXPLORER_REGISTRY_METADATA_SOURCE_URL` | `POST /entities/active`, `POST /entities/versions`, `GET /entities/status`, `GET /entities/status/{id}`, `GET /queues/status` and forwarded world layouts |
| `EXPLORER_REGISTRY_DENYLIST_SOURCE_URL` | `GET /denylist` and `HEAD /denylist` |

Each omitted setting inherits `EXPLORER_REGISTRY_SOURCE_URL`. Each explicit
blank disables forwarding for that group alone. Each base must name the
Registry root. The gateway appends `/denylist` and the other routes, and
startup refuses a base that already ends in `/denylist`. This selection is
independent of the Content reader's `DENYLIST_URLS` and the wallet policy.
Under `island` and `journey`, `serve`, `index` and `profile-images` check
explicit command-line settings against the same host rules as environment
variables. This includes both Registry overrides and their shared fallback.

Keep the shared setting during a rolling upgrade. After every replica supports
the split, select the metadata backend independently and verify entity versions,
signed status reads, queue status and world layouts. Keep the moderation source
unless the node owns the entire published list. An empty moderation source
publishes local rows alone and can lift external denials for downstream readers.
When metadata forwarding is enabled and moderation has no source, startup
logs a warning naming the empty setting. A fully local Registry stays quiet.
Restore the original selectors before rolling back the binary.

`ABGEN_ADMIN_URL` does not enable the gateway
because an abgen build without native Registry state answers these routes
differently. Each effective source is an `http(s)` base URL without credentials, query or
fragment, and startup refuses any other value, naming the variable.

- A loopback host (`127.0.0.0/8`, `::1`, `localhost`, the `ABGEN_ADMIN_URL` rule)
  is the local abgen runtime. It must implement the native Registry routes
  (decentraland/abgen#145 or a compatible release). The gateway forwards the
  signed-fetch `x-identity-*` headers and overwrites `x-original-path` with the
  path Catalyst received, without the query. The native verifier binds that path
  to the forwarded route and accepts only the canonical service path and its single
  Registry-prefix alias.
- Any other host is a public Registry, for example the mirror posture default
  `https://asset-bundle-registry.decentraland.org`. It passes the same SSRF and
  own-host checks as the other explorer sources, at startup and on each request,
  and receives no identity or path headers. Signed `GET /entities/status` calls
  therefore fail in this mode with the Registry's 400 `Invalid Auth Chain`;
  signed reads need the local runtime.
- Empty, the island posture, answers every read from the node's own rows
  ([2026-12-25](2026-12-25-registry-local-reads.md)).

`GET /worlds/{world_name}/manifest` is answered by the worlds core for a world this
node holds as its own, as Explore receives it through `WorldLayouts`: the occupied
parcels of the world's local scenes (every one, ordered by x then y, without scenes on
the content denylist) with its spawn, in the Registry's shape. A world with no such
scene, a name on the worlds name deny list and a blocked world answer the Registry's
empty layout. A world held only as a mirrored copy, a world this node does not hold,
a name the Registry refuses and a request without the interface are forwarded. The
local answer needs no source.

`GET /entities/status/{id}` asks the source first. A `404` there is answered from the
node's own rows when they hold the entity, by id or pointer, as without a source: a
public Registry does not know a scene published to a world of this node, and a publisher
that polls its status would wait on a finished conversion. Any other answer of the source
is passed on, and its `404` too when the node does not hold the entity. Here a platform is
complete when its manifest is stored or the node's conversion ended `converted`: with a
source no job stores the manifests of a publication that failed, and `/ab-cdn` fetches
them on request. A failure to read the rows is a 502, never the source's `404`.

## Local denylist

`GET /denylist` merges the source's list with the node's `content.denylist` rows,
newest first by `created_at`. Only an exact id shared by both lists keeps the
source's entry: CIDv0 ids are case-sensitive, so `QmCase` and `qmcase` both remain.
An operator row reads `{entity_id, reason: null, created_by, created_at, updated_at}`
with `updated_at` equal to `created_at`, in milliseconds as strings.

This is an anonymous public moderation feed. It intentionally includes every kind
of local denylist id (entity ids, content hashes and pointers), and `created_by`
is the operator wallet stored in `content.denylist.added_by`. The administrative
console's access control does not make those published fields private.

The existing shared Explore API state caches only its local rows for five seconds,
sharing one refresh among concurrent requests through the existing content pool.
The expected list is hundreds of rows; the existing hard bound is 100,000 rows,
with an overflow detected by reading at most 100,001. Database failures are cached
for the same five seconds and return 500; expired successful data is not served
on a failed refresh. Operator changes become visible after expiry on the next
read, and restart rebuilds the cache. No table, index or pool is added. The cache
bounds table reads.

With a source configured, each poll starts a fresh GET unless it joins an
identical anonymous poll that started within the last second on this replica
and is still pending. The joining caller receives the first poll's source
data, even if the gateway is already validating the response, reading local
rows or merging the lists. A later poll starts its own GET, which replaces
the pending one for the polls after it. A stalled source therefore holds
only the polls of its first second, for up to 2 seconds of slot wait and
30 seconds of fetch plus local work. Overlapping reads can finish out of
order, as independent polls can. Under continuous polling a source that
stalls until its timeout can hold about 30 reads of one key. Moderation reads
hold at most 32 of the 64 backend requests the gateway allows at once, so a
stalled moderation source leaves the rest to metadata reads.

The router distinguishes the two paths, GET and HEAD, and three Accept choices
(absent, application/json and */*). These twelve keys bound the number of
weak references. Requests with a query, body, content type, credentials,
identity headers, cookies or other Accept choices run independently. The
router applies CORS and HEAD handling to each response separately.

Each waiter can drive the shared request. The last cancellation drops it.
A completed response cannot satisfy a later poll, even when an earlier
waiter has yet to consume it. A non-200 source answer preserves its status
and body. Malformed JSON or
a 200 body that is not an array returns 502, and a refused source configuration
returns 503. The gateway never serves just the local half after a source failure:
a content server polling the list keeps its last good copy on an error, and would
lift the source's ids on a shorter 200. HEAD fetches GET from the source, performs
the same validation and merge, and Axum removes the response body. Cached rows
contain no source response, credentials, request headers or CORS headers, and are
shared by routers using that state, but not by independently configured states.

## Gateway forwarding

Whatever the source, `/entities/active` and `/entities/versions` first apply the
Registry's request rule: a body without a non-empty `pointers` (`ids` is not read)
answers `400 {"ok":false,"message":"No pointers provided"}` and a body that is not
JSON `500 {"error":"Internal Server Error"}`, with no cap on the pointers. A
successful `/entities/active` answer then drops every entity whose id is on the
node's content denylist projection, the one the content reads apply.

Except for HEAD on `/denylist`, which fetches GET, the gateway forwards the
method, raw query, body, content type and `accept`, and
never `authorization`; conditional headers are forwarded except on
`/entities/active` and `/denylist`, whose answers the gateway may rewrite. Registry writes (`/denylist/{id}`
POST/DELETE, `/queues/retry|pause|resume`, `/registry`, `/flush-cache`) are not
routed: the abgen admin bearer stays on the host and those operations remain with
the ops console, behind its sign-in, write switch and audit log.

Each forwarded metadata read makes a backend call. Only identical anonymous
moderation polls can share a pending read. Up to 64 backend requests run at once, bounding buffered
responses at 512 MiB; a read waits up to 2 seconds for a free slot and is then
refused with 503 and `Retry-After: 1`. A request times out after 30 seconds, does
not follow redirects and buffers at most 8 MiB; a failed request or a larger
response returns 502. A
path the URL parser would normalize, such as an encoded `..`, returns 400.
Responses preserve status, body, content type, cache directives, validators,
`Allow` and `Retry-After`. Local `/status`, `/health` and the status-check probes
(`/health/live`, `/health/ready`, `/health/startup`) describe the Catalyst
gateway; they do not establish native worker readiness. Every path under the
prefix, routed by either half or not, answers the Registry's CORS: a 204
preflight with origin `*`, its method list, the requested headers and a one-day
max-age. Behind `infra/gateway`, a response without
`Access-Control-Allow-Origin`, such as the answer to a request without
`Origin`, gets `Access-Control-Allow-Origin: *` from the gateway. The existing
gateway routes Registry traffic to Catalyst, so no additional Nginx upstream or new
service is introduced here, and this change does not select an abgen release.

The alternative of retaining an external Registry cache would duplicate the
entity/profile view and obscure native worker failures. Reimplementing conversion
state inside Catalyst would split the converter's state ownership. The chosen
boundary reuses Catalyst's existing implementations and keeps conversion state
with its existing service.

Compatibility expectations are scoped to Registry source
`63c9ef2bd7365ac7312d8bd23b6759515ca999e5` and explicit checked-in captures.
The profile input error tests use the 2026-11-05 captures at Registry
`f9578d4ab1ab9fdff4576ba6d052b966bd0fd5e9`: malformed JSON returns 500, while a
valid JSON value with invalid `ids` returns 400. The CORS preflight follows the
2026-11-05 capture `AB-12-preflight.json`. Full transport equivalence, including
all failure envelopes, is not implied by sharing the profile implementation.
