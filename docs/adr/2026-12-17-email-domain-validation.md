# Load disposable domains during email validation

## Issue

Each configured replica used to wake every minute to maintain an hourly list, even without email requests. A redeployment during a source outage could leave all replicas without a validated list.

## Decision

Set-email and confirm-email check a local list. Clearing an address skips the check. Confirmation checks list availability before consuming a Turnstile token. When no source is configured, only the local rules apply.

The first request after an hour starts a refresh independent of the request lifetime. Concurrent callers share that work. A usable copy can serve requests immediately. A new replica reads the last validated response from PostgreSQL. Source URL and minimum count are hashed together to isolate policies. No source URL is stored.

Only one replica claims a download at a time. The claim expires after 45 seconds and publication checks ownership. A successful publication signals peers through the shared listener. While another replica owns the download, a single background task on each follower waits for publication. Publication wakes it immediately. A replica with a fresh list consumes delayed signals during validation, including its own publication, without starting another refresh. To recover from lost signals, it checks ownership after a random delay of one to two seconds with a usable list or 125 to 250 milliseconds on cold start. The delay window doubles on each retry up to two to four seconds. This spreads database reads across replicas and leaves time for takeover after the 45-second claim expires. Warm requests continue using the local list. Waiting for another publisher does not trigger error backoff. Download failure retains the prior response and delays another attempt for a minute. Downloads keep the existing 30-second and 4 MiB limits. A claim owner has 40 seconds to publish. A detached follower has 90 seconds including takeover after a lost owner. A cold request waits at most two seconds before returning 503. The per-source claim atomically protects publication of a validated body. A fleet job lease needs a scheduled owner and a lazy revision check only invalidates a cache. Neither provides that publication rule.

We chose a 24-hour maximum age to tolerate a temporary outage while bounding exposure to outdated rules. With no usable list, the request waits up to two seconds before returning HTTP 503. The detached refresh can still recover. An expired list never authorizes a change.

## Reduction and rollout

Remove one periodic job per configured replica. Apply the additive schema before activating the new readers. Old instances can continue to use their own lists during deployment. The existing `notification-disposable-domains` worker series now records refresh attempts, outcomes and durations on demand. Monitor errors, validation latency and 503s. An idle period can legitimately produce no refreshes.
