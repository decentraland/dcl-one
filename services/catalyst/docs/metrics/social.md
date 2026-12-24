# Social RPC metrics

`catalyst serve` answers `/social-rpc`. One socket has
[fixed limits](../comms/comms-crate.md); a request past one is refused at once with a
`RemoteError` of code 6. The series is absent from the scrape until its first refusal.

| Series | Type and labels | Observed at | Notes |
| --- | --- | --- | --- |
| `social_rpc_limit_refusals_total` | counter `limit` = `ports`, `calls`, `streams` | `RpcServer::run` (`services/catalyst/shared/src/rpc/drpc/server.rs`) | One increment for each request refused: `ports` (a `CreatePort` with 8 ports open), `calls` (a unary call with 32 running), `streams` (a stream of any kind with 32 open). |

The known clients stay far below the limits, so any sustained
`sum by (limit) (rate(social_rpc_limit_refusals_total[5m]))` means a client reaches one.
