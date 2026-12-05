# ADR: Referral attribution in the profile setup and in the Explorer

- Status: Proposed
- Date: 2026-12-04
- Decision: The invite, download and jump pages carry the referrer to the installer and to `/play`. A profile setup page registers the invite when it opens and marks it signed up once the profile is deployed. The Explorer registers an invite only for an account it creates itself, when a referrer reached it, the catalyst answered that the account has no profile and Decentraland's peer, in the environment the referral requests go to, confirms it has none, and the client login report waits until the registration is answered.

## Context

A referral starts as a `social.referral_progress` row, created by a signed
`POST /v1/referral-progress {referrer}` from the invited wallet. A signed
`PATCH` moves it from `pending` to `signed_up`. Login days only count for a
wallet that has a row (`record_login_at` in
`services/catalyst/social/src/communities/referral.rs`), so a referral that is
never registered never progresses, and a login reported before the row exists
counts no day. The PATCH needs the row the POST made.

## Decision

- The invite, download, download-success and jump pages carry the referrer
  on: the download page's links and the server-rendered download links take
  the URL's `referrer`, and the download-success page adds it to the installer
  URL for the launcher. Under the `dapps-invite-direct-download` flag, the
  tab keeps the referrer, and a desktop invite goes straight to the download
  (a phone still signs in first). The tab keeps it in session storage (`dcl_referrer`,
  `apps/sites/src/core/lib/referrer.ts`), which only the download pages read
  when the URL lost it: a later visit elsewhere in the tab is not credited to
  an earlier invite.
- `/auth/quick-setup?redirectTo=…&referrer=…` (`apps/sites/src/pages/auth/`,
  view in `library/ui/apps/sites/auth/`) sets up an account without a named
  profile. A named profile on this node, or one that can't be read, goes on
  to the target. This node may not hold an older profile (it skips those
  older than `SYNC_PROFILE_MAX_AGE_DAYS`, and a read-through miss answers an
  empty list), so no profile here counts only once the DAO peer of the
  node's network answers not-found too: `peer.decentraland.org` for
  `networkId` 1 and `peer.decentraland.zone` for 11155111 in the node's
  `/about`. Any other network, or a node that can't tell, has no peer, and
  no profile here then counts as unknown. Only a 200 with a profile or the
  peer's own not-found is its answer: a 404 whose `message` or `error`
  contains "profile not found", ignoring case, as the peers answer
  `{"error":"Not Found","message":"Profile not found"}`. A bare
  `{"error":"Not Found"}`, as a proxy or a missing route answers, and any
  other status or body are unknown. Otherwise the page sends the signed POST once,
  from the browser, so the node records the invitee's own address for the
  IP quota. Its form takes a name (letters and digits, at most 15), the
  terms and the newsletter, with a preview of a random default look. On
  submit it deploys that default under the name, then sends the signed
  PATCH, then signs up the newsletter; a failed deployment sends no PATCH.
- The deploy reads the profile the same way first and deploys nothing over a
  named profile or when it can't tell. It reads the default look from the
  same peer's `/content/entities/active`, since this node may not hold the
  defaults. A named profile found by a retry counts as saved only when an
  earlier attempt sent the deployment and lost its answer (a network
  failure, an abort, the deadline or a 5xx, which a gateway in front of the
  node may answer after the node committed); after a refusal (a 4xx) or a
  failure before the deployment went out, the page goes on as for any named
  profile.
- The Explorer's referrer comes from the launch: `--referrer`, or on web the
  entry URL's, which the download page's and the jump pages' links carry. Only
  `0x` or `0X` and 40 hex digits count. A `decentraland://` link carries none:
  the Unity Explorer (`decentraland/unity-explorer@d160ae375e`) leaves
  `referrer` out of its deep-link allowlist
  (`Explorer/Assets/DCL/Infrastructure/Global/AppArgs/DeepLinkAllowlist.cs`)
  and takes it only as a launcher argument.
- The Explorer registers only an account the catalyst answered it has no
  profile for. A profile read that failed, after which the player chose to
  continue with a default, registers nothing: the account may already exist
  and have an inviter.
- The account must also be absent on Decentraland's peer, which the Explorer
  reads for the invited address: only a `GET /lambdas/profiles/{address}`
  404 whose `message` or `error` contains "profile not found" confirms it, the
  answer Decentraland's peers give an unused address
  (`{"error":"Not Found","message":"Profile not found"}`). A 200 with
  `avatars` is a profile; any other status, a bare `{"error":"Not Found"}`, a
  failure, a timeout or any other body registers nothing. When the peer cannot
  answer, as on an offline stack, the check fails closed and no referral is
  registered. The catalyst that answered the login may not hold an established
  account's older profile: a dcl-one node skips profiles older than its sync
  window and answers a read-through miss as absent, and the services of a page
  or launch may be overridden to a node.
- The peer is the one of the environment the signed requests go to:
  `peer.decentraland.zone` when the `SocialApi` endpoint is on
  `decentraland.zone`, `peer.decentraland.org` when it is on
  `decentraland.org`. For an endpoint on no Decentraland domain (a dcl-one
  node) it is the base domain's Decentraland environment, else
  `decentraland.org`. When the endpoint and the base domain are on different
  Decentraland domains, the Explorer asks no peer and registers nothing.
- The login task asks the peer, only for an account the catalyst has no
  profile for and a launch with a referrer, before the login completes, with a
  ten-second deadline. The account's first profile is published only after the
  login completes, so the check cannot see it.
- The browser sign-in link carries the launch's referrer as `&referrer=0x…`,
  so an account set up on Decentraland's own sign-in page registers its
  referral there.
- Once the new account's first profile is published, the Explorer sends the
  POST and then, only after a successful POST, the PATCH, each once, with a
  ten-second deadline; a sign-out before the PATCH cancels it. The first
  client login report waits until both are answered.

## Consequences

- An invited account registered in the Explorer has its login days counted
  from the first day.
- A phone that opens the app from a jump page carries no referrer: only the
  desktop web Explorer link has it.
- Only the invite, download, download-success and jump pages carry a URL's
  referrer on, the pages an invite or a shared place link opens; another
  page's download button reached with `?referrer=` does not.
- A failed request is not retried; the account is no longer new on the next
  launch.
- An account the DAO peer cannot answer for in time, or has a profile for,
  registers no referral from the Explorer.
- The launcher (`decentraland/launcher-rust@54f81d13d0`) passes a stored
  referrer to the Explorer as `--referrer` (`core/src/installs.rs`). It takes
  the referrer from the `referrer` query of the URL the browser recorded for
  the download (`core/src/download_origin_metadata/referrer.rs`), whatever host
  served it: on macOS from the DMG's `kMDItemWhereFroms`
  (`core/src/environment/macos.rs`), on Windows from the installer's
  `Zone.Identifier`, read by the installer hook
  (`installer-hooks/src/main.rs`). Windows also takes it from the
  `referrer-bridge.txt` that the download gateway's NSIS wrapper writes at
  install time, which the launcher ingests on start
  (`ReferrerStorage::ingest_bridge_file` in
  `core/src/download_origin_metadata/referrer_storage.rs`, called from
  `core/src/app.rs`). An installer served straight from the CDN has no bridge
  file, so a Windows install whose `Zone.Identifier` was dropped, as Windows
  does for a trusted signed installer, carries no referrer.
