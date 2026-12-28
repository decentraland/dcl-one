# catalyst-scene-insights

The creator read API over the multiplayer scene telemetry store, for
`sdk-commands scene-insights` (`logs`, `tail`, `executions`, `metrics`; the CLI changes this
shape needs are listed in the decision record). Design and contract
choices: [scene insights server](../../../docs/adr/2026-11-29-scene-insights-server.md).

Every signed route sits under `/v1/realms/{realm}/scenes/{parcel}`: `realm` is `main` for
Genesis City or a World name (a bare name reads as `<name>.dcl.eth`), and `parcel` is any parcel
of the scene, written raw as `x,y` (never percent-encoded: the signature covers the path).

| Route (under the scene) | Operation | Answers |
| --- | --- | --- |
| `GET .../logs` (`Accept: application/json`) | `logs-read` | `{sceneKey, logs, nextCursor, retentionStart}`; `from`, `to`, `level`, `source`, `q` (3-256 characters), `execution`, `limit` (1-1000), `order` (`asc`, `desc`), `cursor` |
| `GET .../logs` (`Accept: text/event-stream`) | `logs-read` | The live tail: `log` events (`id` resumes with `Last-Event-ID`), `error` events (`{error}`, the end), `retry:`, `: ping`; `limit` (0-1000) replays first; `level`, `source`, `q`, `execution` filter; `from`, `to`, `order`, `cursor` answer 400 |
| `GET .../executions` | `executions-read` | `{sceneKey, executions, truncated, retentionStart}`; `from`, `to` |
| `GET .../metrics` | `metrics-read` | `{sceneKey, from, to, metrics, truncated}`; `from`, `to` |
| `GET .../metrics/{metric}/series` | `metrics-read` | `{sceneKey, metric, type, unit, rateUnit?, stepSeconds, from, to, points}`; `from`, `to`, `step` (10-86400), `execution` |
| `GET /metrics` | none | Prometheus exposition on `SCENE_INSIGHTS_HEALTH_BIND` only |
| `GET /health/live`, `GET /health/ready` | none | On `SCENE_INSIGHTS_HEALTH_BIND` only: 200; ready answers 503 while the store does not answer the reader or the node's content `/status` does not answer |

Every `/v1` request is a signed fetch with the `insights` scoped login; a full login answers 401.
The identity metadata may be `{}`. The World and base-parcel owners read the whole retention; an
operator, collaborator or `logsPermissions` member reads only the deployed entity's rows.
Errors, unknown routes and methods included, are `{"error": "<reason>"}`: 400, 401, 403, 404,
405, 422 (a result too large), 429 (the caller's own limits, with `Retry-After`), 503 (with
`Retry-After`) and 504 (a query out of time). Every answer is `Cache-Control: private, no-store`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCENE_INSIGHTS_BIND` | `0.0.0.0:5000` | The API listener; open it to the gateway alone |
| `SCENE_INSIGHTS_HEALTH_BIND` | `0.0.0.0:5001` | The internal listener for probes and Prometheus |
| `SCENE_INSIGHTS_CLICKHOUSE_URL` | required | The store's HTTP interface, e.g. `http://clickhouse.example:8123` |
| `SCENE_INSIGHTS_CLICKHOUSE_USER` | required | The store's read-only user |
| `SCENE_INSIGHTS_CLICKHOUSE_PASSWORD` or `_FILE` | required | Its password |
| `SCENE_INSIGHTS_CLICKHOUSE_DATABASE` | `scene_telemetry` | The telemetry database |
| `SCENE_INSIGHTS_CLICKHOUSE_MAX_CONCURRENT_QUERIES` | `5` | Queries per process at once; times the replica count, keep it under the reader's concurrency limit |
| `SCENE_INSIGHTS_CLICKHOUSE_TAIL_QUERIES` | `1` | Of those, the ones kept for live-tail polls (at least 1, fewer than the total); each carries 25 open tails |
| `SCENE_INSIGHTS_QUERY_TIMEOUT_SECS` | `10` | One query's limit (sent as `max_execution_time`, so keep it within the reader's constraint) |
| `SCENE_INSIGHTS_METRICS_SERVICE_NAME` | unset | The `service.name` of scene metrics, when known: the metric tables sort by it first |
| `SCENE_INSIGHTS_CATALYST_URL` | required | The node whose public routes the access check reads |
| `SCENE_INSIGHTS_CONTENT_URL` | `<catalyst>/content` | Its content server |
| `SCENE_INSIGHTS_WORLDS_URL` | `<catalyst>/worlds-content-server` | Its worlds content server |
| `SCENE_INSIGHTS_LAMBDAS_URL` | `<catalyst>/lambdas` | Its lambdas root (LAND rights) |
| `SCENE_INSIGHTS_ETH_RPC_URL` | unset | Ethereum JSON-RPC for contract-wallet signatures; unset, they are refused |
| `SCENE_INSIGHTS_TRUSTED_PROXY_CIDRS` | none | Proxies whose single `X-Real-IP` names the client: the gateway's network only |
| `SCENE_INSIGHTS_PERMISSION_CACHE_SECS` | `60` | The longest any access answer is cached (the scene, World permission and decision caches keep half each) |
| `SCENE_INSIGHTS_TAIL_RECHECK_SECS` | `300` | How often an open tail rechecks access |
| `SCENE_INSIGHTS_MAX_TAILS` | `25` | Open tails per process (4 per address, 16 per client source), held to 25 for each tail query; a higher value is lowered to that at startup, with a warning |
| `SCENE_INSIGHTS_REQUESTS_PER_MINUTE` | `120` | Per client address and per wallet; a wallet also runs at most 2 requests at once |

The store can hold a line twice: a batch the collector retried is stored again with the same
timestamp, sequence and event id. Log pages and the tail's replay read such a line once; the live
tail follows insertions and delivers the second copy too, and an execution's `lines` counts both.

Each query also sends `max_result_bytes` (16 MiB): a log page over it is read again with fewer
rows. The reader's profile must let the client set `max_execution_time`, `max_result_bytes` and
`log_queries_min_type` (`readonly = 2`); tail polls and the readiness probe log only failures.

A tail poll the store is too busy for (no tail slot within a second, or the store's own
concurrency limit) does not count as a failure: the tail waits longer before the next poll,
doubling up to 30 s with jitter, and stays open. Five other failed polls in a row close the
stream for the client to resume. The 25 tails per tail query is a starting figure, not a
measured one.

The request rate, the 2 running requests per wallet and the open-tail caps (per process, per
address, per client source) are each counted by one process: with several replicas a wallet's
budget is that many times each figure. The limit every replica shares is the reader's
concurrency in the store, which `SCENE_INSIGHTS_CLICKHOUSE_MAX_CONCURRENT_QUERIES` times the
replica count must stay under.

## Service metrics

Scrape `GET /metrics` on the internal probe listener. Keep this port reachable only by probes and
monitoring. The gateway serves the signed scene metric routes on the API listener. Process labels
use fixed operation names, outcomes and route templates. They exclude scene keys, addresses,
URLs, SQL and message contents. The router initializes 503 and 504 counters for GET and HEAD on
each route so Prometheus can observe the first error after a baseline scrape. Store, upstream and
signature RPC timers record `cancelled` when their futures are dropped.

| Families | Interpretation |
| --- | --- |
| `dcl_http_requests_total`, `dcl_http_request_duration_seconds`, `dcl_http_requests_in_flight`, `dcl_http_request_declared_size_bytes` | API traffic through response headers, including errors by `status_code` and cancellations. The component is `scene-insights`. |
| `wkc_logger_logs_total` | Events emitted after log filtering by `level`, with logger `scene-insights`. |
| `insights_clickhouse_query_duration_seconds`, `insights_clickhouse_result_rows_total` | Admitted queries by operation, excluding probes. Time includes response decoding. Outcomes are `ok`, `error`, `capacity`, `timeout` `too_large` and `cancelled`. |
| `insights_clickhouse_read_rows_total`, `insights_clickhouse_read_bytes_total` | Rows and uncompressed bytes read when ClickHouse supplies them in `X-ClickHouse-Summary`. Missing statistics contribute no sample. |
| `insights_clickhouse_queries_rejected_total`, `insights_requests_rejected_total` | Local query slot timeouts by pool (`global` or `tail`) and request refusals by limit (`signer`, `source_rate`, `signer_rate` or `signature_validation`). |
| `insights_signature_rpc_duration_seconds` | Individual contract verification calls by RPC method and outcome. Cache hits make no call. |
| `insights_upstream_request_duration_seconds` | Content, Worlds and lambdas reads by endpoint and outcome. Use the histogram’s `_count` by outcome for failures. Valid negative answers count as `not_found` and oversized bodies as `response_too_large`. |
| `insights_scene_access_total`, `insights_scene_access_cache_total` | Authorization decisions including rechecks, and lookups in the `scene`, `owners` and `decision` caches. Concurrent readers reusing a fill count as hits. |
| `insights_tail_active_streams`, `insights_tail_streams_rejected_total`, `insights_tail_closed_total` | Active followers, refusals by `global`, `address` or `source` cap and closure reasons including `store_failed` and `reauth_failed`. |
| `insights_tail_events_total`, `insights_tail_bytes_total`, `insights_tail_freshness_seconds` | Log frames and bytes handed to the HTTP stream, including replay. Freshness measures delay since insertion for live rows only. |
| `insights_tail_backpressure_pauses_total` | Pauses for a full client buffer or busy store. |

## Tests

`cargo test -p catalyst-scene-insights` runs the unit tests and `tests/contract.rs`. The contract
test serves the routes against a fake node and a fake store, with requests signed as the CLI
signs them, including the linker dApp's chain, a signature over the gateway's prefixed path,
and the raw `x,y` parcel. `tests/clickhouse.rs` runs every query against a real ClickHouse that
has the telemetry schema loaded. It skips unless `SCENE_INSIGHTS_TEST_CLICKHOUSE_URL` is set, with
`_USER`, `_PASSWORD` and `_DATABASE` for a user that may also insert.
