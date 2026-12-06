# ADR: Account clusters and saved checkpoints from Segment events

- Status: Accepted
- Date: 2026-12-05

## Context

The Segment destination webhooks (`/events-notifier/forward*`,
`services/catalyst/social/src/segment_webhooks`) take events Segment signs with
the shared `SEGMENT_SIGNING_KEY`. That signature proves only that Segment
delivered the event. A Segment write key is public, so anyone can make Segment
deliver an event with the context, IP, anonymous id and properties they choose.
An explorer event also carries the player's login auth chain. The chain proves
that the wallet once delegated to an ephemeral key; it signs nothing in the
event, and every signed request the player sends carries it, so a chain seen
once can be replayed in a forged event.

Operators need two things from these events:

- the wallets that sign in from one IP or one installation (account clusters),
  to decide multi-accounting flags on the credits claim;
- the onboarding progress (checkpoints 1 to 7) the client reports through
  `/forward-onboarding-checkpoint`, which the node validated and then dropped.

## Decision

- Clusters are read from the verified login rows already stored in
  `social.client_events` (`logged-in`, `logged-in-cached`, kept for
  `CLIENT_EVENTS_RETENTION_DAYS`), through three partial indexes over login
  rows: `(ip, address)`, `(anonymous_id, address)` and
  `(address, created_at)`. No table is added.
- After a new login row is stored, the node counts the distinct wallets behind
  its IP and its anonymous id, stopping after four. A login that joins an
  identifier shared by more than three wallets increments
  `explorer_account_cluster_logins_count` (label `kind`) and is logged without
  the wallets.
- `GET /events-notifier/admin/clusters?address=` (or `?ip=`, `?anonymousId=`),
  behind the bearer `CATALYRST_SEGMENT_ADMIN_TOKEN`, lists a wallet's
  identifiers (at most 20, from its newest 500 logins) and the wallets sharing
  each (at most 50). With the token unset, the route refuses every request.
- A cluster never flags a wallet. The operator raises a flag through the
  credits admin (`POST /credits/admin/flags`) or the `credits.wallet_flags`
  channel, as before.
- A Bevy event without `context.launcher_anonymous_id` stores its `userId`,
  the installation's UUID, as the anonymous id, so Bevy installations form
  clusters too.
- `/forward-onboarding-checkpoint` requires a fresh V6 wallet signed-fetch
  request with `bodySha256` in signed metadata matching the exact body.
  Neither a Segment HMAC nor a login chain carried in the body authorizes a
  checkpoint. The verified signer selects the user through the auth server's
  wallet-to-email binding. Body user, wallet, email and metadata never select
  that user. No email binding means no progress row. Direct wallet callers
  need no Segment signing secret, even when delivery authentication is enabled.
  Invalid proof is 401; checkpoint 1-7 must be integral and action `reached`
  or `completed` (400); a storage failure is 500 so the caller retries.
  Repeated progress is idempotent. Contract signatures requiring a remote
  validator are refused on this route.
- `SEGMENT_DENIED_ANONYMOUS_IDS` is an operator-configured, case-sensitive
  comma-separated deny set, empty by default, limited to 1,000 entries of
  128 bytes each. Explorer resolves the launcher id before the Bevy
  installation fallback; web uses `anonymousId`. Denied identifiers write
  neither telemetry nor progress. Web returns `validationPassed: 0`;
  explorer and checkpoint routes return 403. Changes apply on server restart.
- The explorer's CP7 path on `/forward` is unchanged.

## Consequences

- A copied login chain can attach a wallet to forged advisory identifiers,
  but cannot authorize the independent checkpoint route. The existing CP7
  path remains a separate compatibility surface with its existing trust rule.
- Clusters are only as good as the identifiers clients report: a player who
  varies IP and installation is not linked, and a shared IP (a carrier NAT, an
  office) links strangers. The operator reads them as evidence, not proof.
- The three indexes are maintained only by login rows. An existing database
  builds them in the object pass of `catalyst schema migrate`, one heap scan
  each, or beforehand with `CREATE INDEX CONCURRENTLY` (`DATABASE.md`,
  "Segment webhook events workload").
- Checkpoint callers must adopt the body-bound wallet request; unsigned
  Segment checkpoint deliveries receive 401. This backend change does not
  update web sign-in pages to produce that proof.
