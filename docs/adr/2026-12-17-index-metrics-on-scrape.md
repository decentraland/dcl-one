# Derive index lag from verified reads during indexing

Each index replica previously ran `index-metrics` every minute, repeating RPC identity and height requests even on standby. Keep the private metrics listener and remove this periodic registration.

Shop records the raw head from its existing single and grouped walks. LAND reuses its height read and verifies the provider chain ID concurrently with the pass, with a two-second deadline. Persistence is best effort and independent of cursor publication. Store one timestamped observation per endpoint digest and chain ID so standby replicas can report the same observation. Different endpoints cannot supply each other's heights.

A scrape reads observations, cursors and mirror state from PostgreSQL. Concurrent scrapes share one refresh with a two-second deadline and five-second cooldown. A failed read leaves the previous sample timestamp intact. Health checks perform no refresh.

The tradeoff is that no independent probe measures the live chain when all walks stop. Reported lag excludes blocks produced since the observation and bottoms out at zero. On fast chains this can delay lag and stall alerts. Check head age alongside lag. Age out comparisons after the configured interval plus three minutes. Expose the age and alert on a sustained missing comparison even if the database is healthy. Operators can distinguish stale observations from a missing scrape and from a cursor falling behind a moving head. See the [rollout guide](../../infra/monitoring/README.md#index-alerts).
