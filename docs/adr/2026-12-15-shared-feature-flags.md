# One feature flag publisher per Catalyst deployment

**Accepted on 2026-12-15**

Shop, Social and Credits serve the same site. They need the same upstream
`dapps.json` even when a request lands on another replica. A separate request
per consumer could use different site headers and produce different answers.
The deployment shares one document per app. Each consumer still owns its
eligibility rules, overrides and response to an outage.

## Publication and reads

[Explore's publisher](../../services/catalyst/explore/src/api/flag_publisher.rs)
takes the `feature-flags-publish` lease. It requests all configured documents
concurrently at the shortest enabled interval. Each app has one URL. Conflicting
URLs for the same app prevent startup. The shared `Referer` is the origin of
`SHOP_FEATURE_FLAGS_ORIGIN` or, if empty, `SHOP_BASE_URL`. When remote flags are enabled,
the selected URL must use HTTP or HTTPS and contain no credentials.
Only `events.json` receives the optional `X-Address-Hash`.

Each result commits independently under the lease fence. An unchanged response
renews the successful fetch time only for its matching stored ETag. A failure
marks the previous document without extending its lifetime.

The publisher is the only scheduled flag job. After a round, it signals the
[shared listener](../../DATABASE.md#periodic-job-wake-ups) on each server.
That listener refreshes local snapshots from storage through one callback.
It also checks on registration, on reconnection and every five seconds for
missed signals and local overrides. These checks continue on API-only
replicas and when no remote file is configured. Applications read locally
and converge asynchronously. One round can contain successes and failures,
and readers can see different rounds.

| Consumer | Rule |
| --- | --- |
| Explorer and Social | Apply local overrides to the stored document. A failed refresh keeps the last good answer. Explorer alone has bundled defaults. |
| Shop | Require an initial override read. Keep the remote answer for up to ten refresh periods or ten minutes, whichever is longer. Then apply only local overrides. |
| Credits goals | Require each remote policy to be successful and at most two Credits refresh periods old. Keep trial and local rules. Missing Explorer evidence cannot establish an empty allowlist. |
| Builder and Events | Builder reads the stored switch on its transaction. Event reads refresh the Foundation list from storage at most once every five minutes. |

## Deployment and rollback

Apply the additive `0137_shared_feature_flags` migration before starting the
new build. Keep URLs, site origin and intervals equal on every eligible
[primary and standby](2026-12-11-fleet-jobs-standby.md). Drain old flag writers
before enabling the new publisher. Their lease names differ, and an old server
can also write at startup. A write that changes `fetched_at` without updating
`published_at` makes the row ineligible for Shop, Credits and conditional
refresh until the next shared publication. This guard can temporarily close
features. It does not coordinate two generations of writers.

Check `published_at = fetched_at`, `failed = false` and the age of each enabled
app before bringing new replicas into traffic. On rollback, drain new writers
before restoring the prior build. Keep the additive columns and stored rows.

Publication stamps and validators are keyed by app. If a deployment changes
the source or site origin, coordinate the change across writers and require
a fresh, unconditional publication for each affected app before serving
that site's policy.
See [the database contract](../../DATABASE.md#shared-feature-flag-documents).
