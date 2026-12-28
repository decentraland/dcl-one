# Delegated LAND publishing

Use `catalyst linker` as a custom deployment server for a creator who has a
parcel grant. The HTTP contract follows
[linker-server 9639629](https://github.com/decentraland/linker-server/tree/96396294ebb1a0758b9bcbdded8eaee64080f315).
The [design decision](../../../docs/adr/2026-12-22-delegated-land-deployments.md)
describes the signing boundary.

## Start

Use a separate process with a dedicated operator wallet and TLS ingress.
Mount a read-only file containing one hex private key, with an optional
`0x` prefix. Only the linker account should be able to read it. Never put
the key in the command line, grant list or general API environment.
Restart the process to rotate the key. Leave the old server available for
pending uploads while draining traffic.

```sh
export LINKER_PUBLIC_URL=https://linker.example.org
export LINKER_CATALYST_URL=https://peer.example.org
export LINKER_AUTHORIZATIONS_URL=https://grants.example.org/authorizations.json
export LINKER_PRIVATE_KEY_FILE=/run/secrets/linker-key
catalyst linker --bind 127.0.0.1:8090
```

The bind address defaults to the one above and also accepts `LINKER_BIND`.
The public and Catalyst URLs must be separate HTTPS origins without paths.
Use a direct HTTPS URL for the grant file. Redirects are refused. Restrict
outbound access to the two configured authorities. Apply rate and body
limits at ingress and keep the signing service off the ordinary API origin.

## Grants

The JSON document is an array. The example names a single grantee.

```json
[{
  "addresses": ["0x1111111111111111111111111111111111111111"],
  "plots": ["0,0", "1,0"],
  "startDate": "2026-01-01",
  "endDate": "2026-12-31T23:59:59Z",
  "onlyDev": false
}]
```

Both time bounds are optional and inclusive. Dates without a time mean
midnight UTC. Use RFC 3339 for an exact instant. Plots are canonical
coordinates between -200 and 200. Grants for one wallet combine. Entries
marked `onlyDev` are ignored unless `--include-dev-grants` is explicitly set
on a test deployment. A valid array replaces all grants. An empty array
withdraws all grants. Malformed rows and invalid dates skip the row. Invalid
addresses or plots are dropped individually. Check warnings by array index.
If no usable rows remain, the new snapshot authorizes nobody.

The service refreshes on startup and 60 seconds after each attempt. A failed
read, invalid JSON or non-array document leaves the previous snapshot in effect for at most
five minutes from its successful load. The document limit is 4 MiB. The
service refuses new signatures and fails readiness without a fresh snapshot.
For immediate revocation stop ingress and drain the signing process.

## Verify on a test deployment

1. Check `/health/live`, `/health/startup`, `/health/ready` and `/ping`.
   Verify the public content URL on `/about`. Readiness checks the grant
   snapshot. It cannot prove that the operator holds rights on chain.
2. Give the test operator rights to disposable LAND and grant a different
   test wallet access in the document. In Creator Hub choose **Publish to a
   different server**, then **Custom Server** and enter the public origin.
3. Confirm the client can query `GET /content/available-content` and send
   `POST /content/entities`. The creator signs the exact scene CID using
   an ECDSA chain, optionally with an unexpired ephemeral delegation. The
   client must send all text fields including `entityId`, authentication
   and any partial flag before the first file. The service checks the
   signature and an active grant before files, then rechecks the signature
   and parcel grants before signing. It checks the scene type and the metadata parcel set. Inspect the
   target for the same entity ID and the operator's signature.
4. For CIDv1 batches include the form field `partial=true`. The optional
   query flag must agree. Expect 202 and missing hashes until complete.
   A continuation can omit the scene file only while the target can serve
   its bytes at `/content/contents/{cid}`. Confirm that revoking a grant
   between batches prevents completion. The service propagates throttling
   and `Retry-After`.
5. Repeat with an ungranted parcel and confirm refusal before upload.
   Check the deployment log by CID and status. Avoid logging request bodies.

## Capacity and shutdown

Each process reserves up to 1 GiB for incoming file and field bytes across
all batches through forwarding. Allow extra memory for allocator capacity,
decoding, HTTP and runtime overhead. Each batch holds up to 256 MiB of files,
3,000 files, 100 MiB per file, 10 MiB for the scene, and 100 text fields
of up to 100 KiB each (256 KiB combined). The full multipart limit is 272 MiB. The signing
service needs no database.

Receipt allows 300 seconds with a 30-second idle limit. A received batch
keeps its byte reservation while waiting up to 60 seconds for verification
and forwarding. Each process runs four forwards, at most three per creator
to leave room for another wallet. Sixteen availability reads can run
independently with a two-second queue deadline. Exhausting the byte budget
or timing out in either queue returns 503 with `Retry-After: 2`.

A staged read allows 20 seconds. Forwarding allows 600 seconds and sends
`X-Upload-Origin: dcl_linker` and `X-Extend-CF-Timeout: 600`. A peer timeout
returns 504. The CLI's 600-second request timeout includes receipt, queueing,
staged reads and forwarding together. It can expire before the linker
responds. After a timeout or disconnect, check the entity ID on the target
before retrying. The peer may have committed it. Match the CID and owner
in the forwarding log with the result when available.

On SIGTERM or SIGINT readiness fails and new uploads receive 503. After
ten seconds the listener closes and existing requests drain. Allow for
receipt, queueing, staged reads and forwarding in the ingress timeout.
Use `terminationGracePeriodSeconds: 1080` to cover these deadlines, the
drain delay and processing overhead.

Set `LINKER_METRICS_BIND` to a separate loopback socket for Prometheus
scrapes on `/metrics`. The counters are `linker_ping_counter` by path,
`linker_entity_upload_counter` by result and `linker_catalyst_throttled_counter`
by partial mode. The latter counts peer throttling, including staged reads.

## Size the target Catalyst

All grantees share the operator account and may share an egress IP. Size
these settings on the target for their combined traffic before rollout.

- `MAX_PENDING_DEPLOYMENTS_PER_DEPLOYER` (10) and
  `MAX_PENDING_BYTES_PER_DEPLOYER` (1 GiB) cover unfinished scenes.
  Abandoned batches count until `PENDING_DEPLOYMENT_TTL` (one hour)
  and the next cleanup (`PENDING_DEPLOYMENTS_CLEANUP_INTERVAL`, five
  minutes by default). Both durations use milliseconds. Allow room for
  retries and check the overall `MAX_PENDING_BYTES` storage budget.
- `MAX_PARTIAL_UPLOAD_BYTES_PER_MINUTE` (512 MiB) covers all partial
  traffic for that wallet. Raise it for sustained parallel publishing.
- `MAX_CONCURRENT_UPLOADS_PER_SOURCE` (4) is shared across
  `FLEET_API_PROCESSES`. Allow for four forwards per linker replica
  behind the same IP and review `MAX_IN_FLIGHT_UPLOAD_BYTES_PER_SOURCE`
  against the batch sizes.

The per-creator concurrency limit ends with the request. Only the target
tracks pending uploads across replicas and restarts, under the operator
address. One creator can still exhaust shared staging quotas. For strict
isolation use separate operator wallets and origins for independent groups
and size the source limits for any shared egress.
