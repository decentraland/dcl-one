# Bound background tasks to their owners

An API replica may receive speculative image hints long before a reader arrives. Four persistent workers held the sender that kept them alive. Profile warming now starts one temporary task only for eligible work. It admits up to 1,024 waiting images, polls up to four concurrent operations under the existing production limit, and retires when idle. Readers can still join shared production. A cancelled warm request need not cancel a reader's production. Durable renderer claims stay independent.

A scene supervisor with telemetry enabled needs independent deadlines for logs, metrics and limiter cleanup. One supervised task polls the three futures concurrently. Starting twice must not duplicate exports. Stopping must bound outstanding work and final flushes even when the collector stalls. Each supervisor owns its own buffers and exports through shutdown.

Neither task needs a distributed lease. On rollout, compare warm completions, image latency, pending renders, dropped log and metric records, and supervisor shutdown latency between old and new processes. Both changes are reversible without a data migration.
