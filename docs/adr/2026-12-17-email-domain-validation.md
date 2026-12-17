# Load disposable domains during email validation

## Issue

Every configured replica ran a timer each minute to maintain an hourly list, including nodes with no email traffic. A newly started replica could accept an address before its first download completed.

## Decision

Check the list on set-email and confirm-email after request validation. Clearing an address skips the download. A replica without a configured source keeps the local validation rules. Each configured replica shares one download across concurrent cold requests and refreshes on the first check after an hour. The caller doing the refresh can wait up to the existing 30-second download limit. Other callers can use the last complete list.

A failed or undersized download preserves the previous list and delays another attempt for a minute. If a configured replica has never fetched a valid list, it returns HTTP 503 before mutating email state. This deliberately closes the cold-start gap and makes initial validation dependent on the configured source.

## Reduction and rollout

Remove one periodic job per configured replica. No database migration or leader election is needed. Watch validation latency and 503 responses while replicas warm up. Rolling back restores the periodic fetch.
