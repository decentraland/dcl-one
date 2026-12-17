# Collect connector and webhook measurements on scrape

## Issue

Each serving replica sampled local connector diagnostics every 15 seconds and queried the shared webhook budget every five seconds, even without a metrics consumer.

## Decision

Use the existing metrics endpoint. Attach the connector once it is available. Read local counters from a weak reference and sample the database in parallel with sync status. Rate limit both local diagnostics and the budget query to one attempt per five seconds per replica. The first scrape waits for the initial budget query, which has a 500 ms deadline. Subsequent refreshes run in the background under the same lock. Concurrent scrapes use the last completed observation. Only a failed or timed-out read clears the sample success gauge. Both preserve the previous counts.

## Reduction and rollout

Remove two periodic jobs per serving replica. Gauge freshness now follows the scrape cadence. Each replica exposes its own connector measurements. Webhook recovery and compaction retain their own schedules and lease rules, and the health endpoint performs no sampling. Monitor scrape latency and budget sample success during rollout. No schema change is required.
