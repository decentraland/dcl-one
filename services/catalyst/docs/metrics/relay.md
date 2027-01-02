# Transaction relay

The relay runs in `catalyst serve`. Scrape each replica's operator `/metrics`
endpoint and sum counters across replicas. Every label value below comes from
code; wallets, contracts, nonces and error messages are never labels.

| Family | Labels and meaning |
| --- | --- |
| `catalyst_relay_requests_total` | `result`: `ok`, `forwarded_error`, `not_sent`, `uncertain`, `rate_limited`. Counts handler responses, including recovered approval-request answers. A successful HTTP answer is not proof of chain settlement. |
| `catalyst_relay_request_duration_seconds` | Same `result`; elapsed handler seconds including validation and dispatch. The shared HTTP metrics also cover requests interrupted before a response. |
| `catalyst_relay_validation_total` | `reason`: `schema`, `sale_price`, `contract`, `transaction`, `gas_limit`, `wallet_quota`, `free_budget`, `gas_price`, `payment_rule`, `unavailable`, `other`; additional check diagnostics: `selector`, `nested`, `refused_method`, `reported_token`, `undecodable_sale`, `self_relay`, `simulation` (the call was refused), `simulation_unavailable` (it could not be simulated), `unsupported_target`, `unverifiable_target`, `audited_domain`, `invalid_signature`, `stale_nonce`, `future_nonce`, `untrusted_collection_code`, `nonce_mismatch`. A refusal can increment its check diagnosis and its response category; do not sum this family to count requests. |
| `catalyst_relay_refresh_total` | `source`: `address_list`, `relayer_accounts`, `broadcast_address`, `gas_balance`; `result`: `ok`/`error`. Counts actual source reads, including the bundled address list, rather than cache hits. No reads means no sample. |
| `catalyst_relay_dispatch_total` | `provider`: `oz`, `direct`, `upstream`; `result`: `started` and a terminal observed result. Local outcomes: `hash_observed`, `refused`, `failed_with_hash`, `timeout`, `error`. Upstream outcomes: `response_ok`, `response_error`, `error`. A started call without a terminal result may still be in flight or interrupted. |
| `catalyst_relay_dispatch_duration_seconds` | Same provider and terminal result as dispatch; seconds spent waiting for the provider, excluding validation. |
| `catalyst_relay_provider_events_total` | `provider`, `event`: observed `canceled`, `expired`, `failed` statuses from OZ and errors containing the standard insufficient-funds message (`no_balance`). These are observations, not chain-settlement or retry guarantees; repeated terminal observations can count twice. |
| `catalyst_relay_recovery_checks_total` | Each attempted queue call by `query`, including empty checks and probes that time out waiting for a pool connection. The initial probe is `probe`, the second deadline read after a sparse named claim is `remaining`, and direct calls are `named`, `unnamed` or `sweep`. |
| `catalyst_relay_recovery_claim_age_seconds` | Age of an approval claim or quota reservation when selected for recovery. The `queue` label is `named`, `unnamed` or `parked` for an expired or settled reservation. Repeated claims count again. |
| `catalyst_relay_gas_balance` | `network`: `matic`, `ethereum`. Whole native coins in the wallet of the node's own signer, on replicas that hold its key. A scrape starts a read at most once every 5 minutes and shows the last one, so it has no sample before the first read ends. An OZ relayer's wallets are not read here. |

Compare the rate of queue calls to the rate of
`catalyst_relay_recovery_claim_age_seconds_count` when claims are active.
This excludes per-row settlement and provider calls. Age buckets cover
claimed work only. A growing queue for an unavailable provider needs a
separate check of the due rows in PostgreSQL.

Use `sum(rate(catalyst_relay_requests_total{result="rate_limited"}[5m]))`
for client burst refusals and
`sum(rate(catalyst_relay_validation_total{reason=~"stale_nonce|future_nonce"}[5m]))`
for signing races. Address-source errors are
`sum by (source) (rate(catalyst_relay_refresh_total{source!="gas_balance",result="error"}[5m]))`.
A balance is read at most once every 5 minutes, so its errors need a longer window:
`increase(catalyst_relay_refresh_total{source="gas_balance",result="error"}[30m])`.
They leave the last balance shown, so watch them beside a low balance.
Dispatch timeouts and errors need investigation of the recorded transaction or
approval-request state before retrying; metrics cannot establish that a send
never reached the chain. Configure alerts against measured traffic and the
operator's availability targets; no production baseline is established here.
