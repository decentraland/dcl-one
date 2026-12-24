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
concurrently at the shortest enabled interval, with at least ten seconds
between rounds. Each area declares its apps, source and refresh interval.
Only an enabled Social source can set the shared dapps request timeout.
The publisher compares parsed URLs, including normalized hosts and default
ports. Each app has one URL. The shared `Referer` is the origin of
`SHOP_FEATURE_FLAGS_ORIGIN` or, if empty, `SHOP_BASE_URL`. When remote flags are enabled,
the selected URL must use HTTP or HTTPS and contain no credentials.
Only `events.json` receives the optional `X-Address-Hash`.

When Social or Credits enables its source, an explicit `SERVICE_BASE_URL`
or `CREDITS_SERVER_URL` respectively must match that origin. A bare Credits
host implies HTTPS. An empty setting inherits the shared site. Source and
audience conflicts stop eligible publishers at startup. Reader-only servers
warn and continue. Explorer, Builder and Events previously requested the
decentraland.org audience. They now use the shared site too. Check targeted
answers before changing the origin, especially for Foundation addresses and
reward policies.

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
and readers can see different rounds. When only the policy stamps change,
the listener skips the Explorer reload and still updates policy readers.

| Consumer | Rule |
| --- | --- |
| Social | Without `FF_URL`, use only local settings and overrides. With it, load the shared dapps document and retain the last good answer on failure. |
| Explorer | Apply local overrides to the last mirrored document or bundled defaults. Startup, explicit admin reloads and other replicas follow the same rule with mirrors on or off. Credits-only publications leave this base intact. Bundled defaults remain unsourced until an actual mirror succeeds. |
| Shop | Require an initial override read. Keep the remote answer for up to ten refresh periods or ten minutes, whichever is longer. Then apply only local overrides. |
| Credits goals | Require each remote policy to be successful and at most two effective Credits refresh periods old. The reader and publisher both apply a ten-second minimum per period. Keep trial and local rules. Missing Explorer evidence cannot establish an empty allowlist. |
| Signed on-demand Credits | Only deployments configured for signed grants request Core. Read the published `core` document on the grant transaction. Require a healthy publication within two Credits refresh intervals and an enabled `core-shop-usd-credits` flag. Local overrides do not authorize a grant. |
| Builder and Events | Builder reads the stored switch on its transaction. Event reads refresh the Foundation list from storage at most once every five minutes. |

## Deployment and rollback

Before starting the new build, apply the additive `0138_shared_feature_flags` migration.

**Required environment changes before rollout**

1. Select the shared site with `SHOP_FEATURE_FLAGS_ORIGIN` or `SHOP_BASE_URL`.
2. With `FF_URL` enabled, clear `SERVICE_BASE_URL` if it still points at the
   Social service host or any other origin. With `CREDITS_FEATURE_FLAGS_URL`
   enabled, clear `CREDITS_SERVER_URL` if it points at a different origin.
   Each empty setting inherits the shared site. Explicit matching origins
   can stay. Check primaries and standbys before restarting any of them.
3. Confirm that Explorer, Builder and Events return the expected variants
   for this site. Set the shared origin to `https://decentraland.org` when
   deploying the default mirror configuration.
4. Keep `EXPLORER_MIRRORS_ENABLED` consistent on every publisher candidate,
   including standbys. Changing modes during takeover forces a full fetch
   and changes whether the response updates the served Explorer document.

Check the logged Referer and interval per app on a staging server
with the intended configuration. Check that every publisher supplies both
Credits documents within the reader’s two-period deadline. Credits warns
once per outage per document on use and withholds dependent rewards.
Keep URLs, site origin and intervals equal on every eligible
[primary and standby](2026-12-11-fleet-jobs-standby.md). Drain old flag writers
before enabling the new publisher. Their lease names differ, and an old server
can also write at startup. A write that changes `fetched_at` without updating
`published_at` makes the row ineligible for Shop, Credits and conditional
refresh until the next shared publication. An already running Shop reader
can use its previously stamped bytes up to the original deadline. A cold
reader must wait for a new publication. This guard cannot coordinate two
generations of writers.

Old API replicas that only read flags can keep serving during the rollout.
On the first Credits-only insert, the publisher stores a valid bundled
Explorer document so these replicas can still apply local overrides. New
readers check `document_is_bundled` to distinguish this fallback from a
successful mirror, even if the two documents have identical flags.

If testing an earlier revision of this PR, drain those
readers and writers first. A row already overwritten by a Credits-only
request carries no history. Restore the intended Explorer base or run a
fresh mirror before disabling it. A rollback to that build requires a fresh
publication before relying on Credits policy.

Check `published_at = fetched_at`, `failed = false` and the age of each enabled
app before bringing new replicas into traffic. On rollback, drain new writers
before restoring the prior build. Keep the additive columns and stored rows.

Publication stamps and validators are keyed by app. If a deployment changes
the source or site origin, coordinate the change across writers and require
a fresh, unconditional publication for each affected app before serving
that site's policy.
See [the database contract](../../DATABASE.md#shared-feature-flag-documents).
