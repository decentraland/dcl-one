# Local development

Needs [Nix with flakes](https://nix.dev/install-nix) on Apple Silicon macOS,
Linux or WSL2 (clone outside `/mnt/c`).

```sh
git clone https://github.com/decentraland/dcl-one.git foundation  # GIT_LFS_SKIP_SMUDGE=1: skip docs media
cd foundation
nix develop                        # FOUNDATION_DEV_AUTOSTART=0: no services
nix develop --command make check   # non-interactive: never starts services
```

`flake.nix` pins nixpkgs to a nixos-unstable commit. The Update nixpkgs workflow
proposes the current tip on the first of each month; `python3
tooling/nixpkgs-update.py` does the same locally.

`nix develop` starts a per-checkout PostgreSQL 18, API, Sites, LiveKit with its
RTMP Ingress and Valkey, NATS and Pulse that outlive the shell and reload on edits.

Ports, from base 5210 (`FOUNDATION_DEV_PORT` on first use; saved in
`.cache/dev/settings.json`): API and `/ws` +0, its metrics +1, Sites and Pulse WebTransport +2,
PostgreSQL +3, LiveKit +4..+6, index metrics on TCP +6, Pulse ENet and `/metrics` +7, NATS +8, its
monitor +9. Behind a [public origin](#serving-over-https) Pulse's ENet is UDP 7777 instead.
The ingress takes the first free block 10000 above the base (`ingress_port`):
Valkey +0, RTMP +1 (every interface), the ingress relay +2, health +3 and the message
router's `/metrics` and `/health` +4. An occupied saved port fails startup.

A stream key from `/scene-stream-access` streams to the `rtmp://…/x` URL it comes with
(`foundation-dev status` prints it). Behind a public origin that URL names the origin's
host, so its RTMP port must be reachable there directly: a TLS front or an HTTP tunnel
does not carry RTMP. The ingress needs a minute or two on its first start while
GStreamer scans its plugins. A stack started before the ingress existed needs
`foundation-dev down`, then `up`.

| `foundation-dev …` | Action |
| --- | --- |
| `status` | URLs, health, Pulse SPKI hash |
| `wait --timeout 1800` | Wait for readiness |
| `logs`, `restart <service>` | After lockfile changes restart `web-install`, then `sites` |
| `up`, `down` | Start or attach, stop (`--postgres-only`) |
| `profile mirror\|testnet\|offline` | Switch profile while stopped |
| `origin https://host[:port] [--cert … --key …]`, `origin local` | Serve behind a TLS front while stopped (below) |
| `service install\|uninstall` | Login service (WSL: `systemd=true`) |
| `trades-snapshot <file>` | Snapshot for `FOUNDATION_DEV_TRADES_SNAPSHOT` |
| `env` | App URLs, `FOUNDATION_DEV_TEST_DATABASE_URL`, `FOUNDATION_DEV_STACK_PROFILE` |

Without this Chrome profile, `/play` logs `pulse: webtransport connect failed`
and shows no other avatars:

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --user-data-dir="$(mktemp -d)" \
  --webtransport-developer-mode --ignore-certificate-errors-spki-list=<hash from status>
```

Community chat needs the message router, which the stack runs only when
`.cache/dev/settings.json` names its binary:

```sh
(cd services/catalyst && cargo build -p catalyst-message-router --features livekit --bin catalyst-message-router)
# settings.json: "message_router_bin": "<checkout>/services/catalyst/target/debug/catalyst-message-router"
foundation-dev down && foundation-dev up
```

The `message-router` task then starts after LiveKit and the API, restarts
whenever it exits with an error (as Pulse does), and is ready once its
`/health/ready` on `ingress_port + 4` answers. It signs its token requests with the generated
`MESSAGE_ROUTER_KEY`, and the API mints its LiveKit identity. That identity is
`message-router-prd-0` on loopback or behind an origin with a port, and
`message-router-dev-0` behind a bare host. Those are the identities `/play`'s
Explorer trusts. A native Explorer trusts `-dev-0` only when started with a
`--base-domain` other than decentraland.org. With `public_origin` on a bare host,
chat routes only from the page at that origin: `foundation-dev desktop` and a
browser on the loopback URL keep decentraland.org and look for `-prd-0`. A path
that is not executable only prints a warning.

`/about` answers 503 while Pulse is down. Pulse exits when it loses its generation lease (a PostgreSQL
restart, or a keepalive slower than the lease after sleep or under load), and the supervisor starts it
again with a fresh generation, without limit. A stack started before this policy keeps the old one until
`foundation-dev down` and `up`.

## Data profiles

- `mirror` (default) refreshes the Events catalogue hourly and reads content and worlds through on a miss. Events answer 503 until their first pass. The Places and Worlds catalogues use held rows.
- The `mirror` and `testnet` profiles use read-through without scene sync, so they cannot publish a complete [Genesis City manifest](../services/catalyst/docs/places.md#genesis-city-world-manifest). `GET /world-manifest.json` serves the last stored document or returns 503. The `offline` profile computes it after a local Genesis scene deployment.
- `WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS` trusts the upstream's deployer list; it is not verification.
- Deployments answer 503 except profiles (`SERVE_UNSYNCED_DEPLOY_TYPES=profile`); nothing is written upstream.
- `offline` (`FOUNDATION_DEV_PROFILE=offline`) starts empty for local deployments. It runs no collections mirror, so the `/create` builder's draft routes answer 503 on it; `mirror` and `testnet` serve them once the first Polygon collections pass completes.
- On `mirror` and `testnet`, `/create`'s builder reads its network's Polygon RPC (`RPC_ENDPOINT_POLYGON`), and once the stack is up `foundation-dev` asks the node for the base avatar wearables, which read-through copies from `SYNC_SOURCE` within a few minutes; until then `/create`'s base wearable pickers are empty. Browse at `127.0.0.1` or `localhost` alike: the page takes the token metadata base from the node's `/about`.
- On `mirror` and `testnet`, the builder reads Polygon chain changes (a publication, an approval, a transfer) from the collections mirror, so they reach `/create` 5 to 15 minutes after their block; production's collections index takes seconds ([ADR](adr/2026-12-13-builder-chain-state-from-the-collections-index.md)). For production timing, stop the stack, set `"collections_index": true` in `.cache/dev/settings.json` and start it: the index then walks Polygon and owns its catalogue. The first walk took about 3 hours of an awake machine on Amoy (keep it awake, for example with `caffeinate -i`); a mainnet walk is not measured. Until it publishes, the builder keeps reading the mirror. Keep the setting on for that database: once the index owns Polygon, turning it off freezes the catalogue at its last publication, and the builder's writes and access decisions (and the Shop's priced Polygon reads) answer 503 once that is more than 30 minutes old (`DATABASE.md`, "Mainnet catalogue cutover").
- The builder reads the third-party registry only from the node's registry index, which the development profiles leave off, so on a default stack `/create/collections` lists standard collections only and the routes that need a linked collection's provider answer 503 "The third party registry is not available". To work with linked collections, stop the stack, set `"registry_index": true` in `.cache/dev/settings.json` and start it. The first walk took about 80 minutes on Amoy (from block 12,126,197); a mainnet walk is not measured. Linked collections stay unavailable until it publishes, and are again within 30 minutes of turning the setting off.
- `testnet` (`FOUNDATION_DEV_PROFILE=testnet`) mirrors the Shop's catalogue and order book from Decentraland's testnet (.zone, Amoy and Sepolia) for [`tooling/shop-trade-journey`](../tooling/shop-trade-journey/README.md). Trades settle on Amoy. Sepolia supports direct NAME registration with MANA through the buyer’s wallet. The server reads the registrar and controller through the explicit Sepolia entry in `TRADE_RPC_URLS`. Start it in its own worktree: a stack holding data of another profile refuses to switch to it, and a testnet stack refuses `trades-snapshot`. Credits settle through dcl-one's own CreditsManager on Amoy with mock card top-ups (the Shop refuses the shared upstream one); the stack signs them only when `.cache/dev/credits-signer.key` holds a key with that contract's signer role. Without `.cache/dev/relayer.key` the relay forwards to the .zone transactions API and refuses that manager itself (the published contract list doesn't carry it), so a credits purchase is a transaction the wallet pays gas for and in-app wallets can't buy with Credits on this profile. With a testnet-only key there, funded with Amoy POL, the relay admits the bundled list's `amoy` entry, which carries the manager, and the stack signs and pays every relayed transaction itself on Amoy only (capped at 200 gwei per gas, and at 100 free calls a day: approvals, cancels, anything that is no sale or credits spend, except `createOrder` on the legacy Marketplace contracts, which it refuses). The stack leaves `TRANSACTIONS_UPSTREAM_URL` unset. Elsewhere the key does little on Amoy, where the node knows no Decentraland MANA or store contracts: `/v1/payments/config` names it as `payTo` but answers disabled. Sales and credits purchases are bounded only per address, so a testnet stack refuses to start with a relayer key behind `FOUNDATION_DEV_PUBLIC_ORIGIN`: return it to loopback (`foundation-dev origin local`) or remove the key.
- Never delete `.cache/dev` to fix a migration failure.
- Keep `settings.json` with the database; without it startup refuses to create credentials.
- Use Linux for exact `en_US.utf8` collation comparisons.

## Worlds isolation and manual imports

Set these values in the `catalyst serve` deployment environment to stop the
Worlds mirror and read-through. Apply them even if some Worlds or their files
and grants are still awaiting import.
Publish and manage Worlds on this node after the handoff.

```dotenv
WORLDS_CONTENT_MIRROR_ENABLED=false
WORLDS_CONTENT_MIRROR_SOURCE=
WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS=false
```

With `NODE_POSTURE=mirror`, omitting the source restores the default Worlds
host. With an empty source and the schedule off, an absent world gives 404 on
`/about` and an empty unfiltered `/scenes` list. The node also stops using the
Worlds source for blob misses. `READ_THROUGH_ENABLED` and `SYNC_SOURCE` still
control direct CID reads from configured Content peers on both mounts. With
the retired source unreachable, verify a held World and the expected missing
or denied responses on a cold node and after restart. Import wanted data
manually using the [Worlds migration mapping](../tooling/migration/sources/worlds-content-server/MAPPING.md).

## Satellite regions

`/satellite/{z}/{x}/{y}` and `/api/satellite/{z}/{x}/{y}` render PNGs from
[stored region images](../DATABASE.md#satellite-render-caches) over the
parcel grid. A missing region shows the grid, or transparency without a
grid. Regions and thumbnails are read-only in every posture. No job adds,
refreshes or prunes them. Adding new PNG regions is unsupported.

Each `explore.satellite_region` row refers to a `blob_cid` object in the
blob store. Replicas reload the index when its revision changes.
`/mirrors` reports the local region count as `satelliteRegions`. It counts
index rows and does not check their blobs. Rendering skips a region whose
blob is missing or unreadable and logs a warning. That tile can stay
cached until the next grid update, even once the blob is back. After a
restore, restart the replicas, then fetch and decode a tile over the
restored regions from each one. The public and admin mirror reports omit
the retired `satellite` job.
See the [PNG compatibility decision](adr/2026-12-21-satellite-region-pngs.md).

`catalyst serve` rejects nonblank values for `SATELLITE_MIRROR_UPSTREAM_URL`,
`SATELLITE_MIRROR_INTERVAL_SECS`, `SATELLITE_MIRROR_ALLOW_PRIVATE_UPSTREAM`
and their `_FILE` forms, even an interval alone or an explicit `false`.
The retired `--satellite-mirror-*` flags fail argument parsing for every
subcommand.

`SATELLITE_SOURCE_BUDGET_MB` and `SATELLITE_OUTPUT_ENTRIES` still size the
renderer caches. The HUD and Shop use the separate
[`/satellite-maps` JPEG service](../infra/containers/README.md#genesis-city-satellite-images).

## Production APIs in use

dcl-one still reads these Decentraland-operated services. Each row is temporary until its exit criteria are met. Hosts are `*.decentraland.org` unless a row says otherwise, and the repo records no upstream owner for any of them.

How the host is chosen:
- **Catalyst:** `NODE_POSTURE=mirror` supplies the upstream defaults in `services/catalyst/config/src/posture.rs` (`ROWS`). All postures default to the node's public URLs for profile pictures, the minimap, LAND images and community thumbnails. Badge art uses the local route when `BADGES_ASSETS_DIR` is configured, unless an explicit public base overrides it. A local URL can still trigger an upstream read on a miss. Leaving `PROFILE_CDN_BASE_URL` unset enables face warming for profile and search results. During rollout, compare outbound profile image requests and blob writes at similar request rates. Set an explicit public image base to stop warming if needed. The repo does not record which posture each deployment runs, so a "mirror" row is production traffic only where a deployment runs that posture. The `mirror` dev profile sets its own values through `tooling/dev.py` (`runtime_env()`). On mainnet it keeps the collections mirrors and all three subgraph URLs on, unlike the posture's defaults. The `offline` profile (used by CI's `dev-smoke.sh`) sets none.
- **Sites and the `/play` web host:** they reach the node through `CATALYST_URL` or the page origin, and the gateway serves the node's prefixes (`infra/gateway/routes.nix`, `root-aliases.nix`). Only the rows below leave that path.

Status values:
- **production:** deployed code calls the host by default;
- **mirror:** production under the mirror posture, and the dev `mirror` profile;
- **inactive by default:** production code that runs only when the named variable is set;
- **dev-only** and **CI-only:** what the names say.

| Entry | Where | Owner | Exit criteria |
| --- | --- | --- | --- |
| Content sync `peer`, `peer-eu1` and `peer.dclnodes.io` (`/content/snapshots`, `/content/pointer-changes`, `/content/contents/{hash}`). These are the `SYNC_SOURCE` fallback under `NODE_POSTURE=mirror` (`DCL_PEERS` in `config/src/posture.rs`). `SYNC_FROM_DAO` reads the L1 Catalyst registry over `ETH_RPC_URL` at startup and every 30 minutes. When the registry supplies other public HTTPS peers, they replace the current list. An empty or failed lookup keeps the current list. The dev `mirror` profile runs without the sync worker. Status: mirror | `services/catalyst/content/src/sync/` | `@decentraland/apis` | Prove a fresh node can bootstrap and stay current from an operator-controlled source with DAO discovery off. Verify active pointers, signed entities, referenced blobs and delayed retries. |
| Content read-through `peer`, `peer-eu1` and `peer.dclnodes.io` (`/content/entities/active`, `/content/audit/{type}/{id}`, `/content/contents/{hash}` under the mirror posture). On-demand entity fills use `SYNC_SOURCE`. Blob misses also try `WORLDS_CONTENT_MIRROR_SOURCE`. A running sync worker retries unresolved entities with its own peer list. `READ_THROUGH_ENABLED` also enables on-demand Worlds reads. The dev `mirror` profile sets `SYNC_SOURCE` to `peer` and `peer-eu1`. Status: mirror | `services/catalyst/content/src/read_through.rs` | `@decentraland/apis` | Set `READ_THROUGH_ENABLED=false` to stop on-demand fetches. For scheduled Content acquisition, set `SYNC_ENABLED=false` or point the follower to an operator-controlled source serving dcl-one publications and manual imports with `SYNC_FROM_DAO=false`. Follow the [Worlds isolation settings](#worlds-isolation-and-manual-imports) to stop acquisition from the Worlds source. On a cold process and after restart, verify authorized reads of local publications and imports that have their files present. Unmigrated data, including a file referenced by a local entity, returns the usual missing or denied result without an upstream fetch. Publish or import wanted items manually. The operator-run `catalyst content repair-profile-snapshots` command reads `SYNC_SOURCE` when invoked. |
| Catalyst discovery uses `rpc` (`/mainnet` or `/sepolia`, L1 Catalyst registry via `ETH_RPC_URL`). Explorer's realm trust check reads `/lambdas/contracts/servers`, which caches its own registry lookup. Status: production | `services/catalyst/shop/src/market/contracts.rs`, `library/explorer-core/lib/trustedRealm.ts` | `@decentraland/apis`, `@decentraland/client` | Verify realm trust with the chosen registry source, including an empty cache and a failed refresh. |
| Chain RPC `rpc` (`/mainnet`, `/sepolia`, `/polygon`, `/amoy`, JSON-RPC). `ETH_RPC_URL`, `RPC_ENDPOINT_POLYGON`. When unset, defaults to `rpc.decentraland.org/<chain>?project=dcl-one` (`config/src/config.rs`, `default_rpc_urls`) under mirror or no posture. Status: production | `content/src/sync/worker.rs`, `content/src/validator/`, `land-authz/src/`, `shop/src/{evm,mana,market,coupons}/`, `builder/src/handlers/publication.rs`, `src/index.rs` | `@decentraland/apis` | No target yet |
| RPC relay upstreams `rpc` (`RPC_UPSTREAM_{MAINNET,ETHEREUM,SEPOLIA,POLYGON,MATIC,AMOY}`); the OpenSea resolver's RPC legs reuse them. Status: mirror | `src/ops/rpc/routes.rs`, `explore/src/opensea.rs` | `@decentraland/apis` | No target yet |
| Shop checkout RPC `rpc` (`/polygon`, `/mainnet`, `/amoy`, `/sepolia`). `DEFAULT_RPC`, overridden by `VITE_SHOP_RPC_*` (no deployment sets it), or in tests and local builds only by `window.__SHOP_CHAIN__.rpc` (`pageOverride` in `library/web-core/shop-chain-env.ts`). The market reader uses `rpc/amoy` only on Amoy. Status: production (browser) | `library/ui/apps/shop/checkout/chain/config.ts`, `chain/rpc.ts`, `checkout/lib/authorizations.ts`; `apps/sites/src/features/shop/market/lib/rpc.ts` | `@decentraland/web-applications` | Reads go through the node's relay (`${catalystBase()}/rpc/<network>`, as `library/ui/apps/shop/land/evm.ts` already does), served by `services/catalyst/src/ops/rpc/` |
| Feature flags `feature-flags` (`/dapps.json`, `/builder.json` for creators). Sites uses `FEATURE_FLAGS_URL` (default `https://feature-flags.decentraland.org`) and `FEATURE_FLAGS_ORIGIN` through `/internal/feature-flags`. Shop browser fallback uses `FLAGS_SERVICE`. Catalyst's [shared publisher](adr/2026-12-15-shared-feature-flags.md) uses `FF_URL` and `SHOP_FEATURE_FLAGS_URL` under the mirror posture. Optional `CREDITS_FEATURE_FLAGS_URL` selects `dapps.json` and `explorer.json`. Sources for each file must agree. Status is production for Sites and mirror for Catalyst. | `apps/sites/src/data/lib/feature-flags.server.ts`, `auth/sign-in-flags.server.ts`, `library/shop/discovery/lib/rolloutFlags.ts`, `services/catalyst/explore/src/api/flag_publisher.rs` | `@decentraland/web-applications`, `@decentraland/apis` | Sites and Shop browser clients use a node endpoint that serves the requested app with local overrides. The current Explorer handler serves the configured Explorer snapshot. |
| Explorer download counts (the `explorer-alpha-downloads.json` shape). Read only when the deployment sets `DOWNLOAD_COUNTS_URL`; a 2 s deadline, then the last total; with no total the home page shows "+400K". Status: production | `apps/sites/src/data/lib/download/counts.server.ts` | `@decentraland/web-applications` | No target yet |
| Genesis Places catalogue `places` (`/api/places`, hourly). `PLACES_MIRROR_UPSTREAM=true` and a configured `PLACES_UPSTREAM_URL`. Status: inactive by default | `services/catalyst/explore/src/places/mirror.rs` | `@decentraland/apis` | The node serves its own catalogue. Use the [manual Places import](../tooling/migration/sources/places/MAPPING.md) for wanted records. |
| Worlds catalogue `places` (`/api/worlds`, hourly). `WORLDS_MIRROR_UPSTREAM=true` and a configured `WORLDS_UPSTREAM_URL`. Status: inactive by default | `services/catalyst/explore/src/places/mirror.rs` | `@decentraland/apis` | The node serves the Worlds catalogue it holds. Use the [manual Places import](../tooling/migration/sources/places/MAPPING.md) for wanted records. |
| Events `events` (`/api/events`, `/api/events/{id}`). `EVENTS_UPSTREAM_URL`. Status: mirror | `explore/src/events/mirror.rs` | `@decentraland/apis` | `EVENTS_MIRROR_ADOPT` adopts the mirrored rows as local once the old service stops ([explore API parity ADR](adr/2026-11-05-explore-api-parity-contract.md)) |
| Event posters `events-assets-099ac00` (`/poster/{file}`, `/poster-vertical/{file}`). `EVENTS_POSTER_UPSTREAM_URL`. Status: mirror | `explore/src/api/posters.rs` | `@decentraland/apis` | With a rewrite domain, event records use the node's `/events-assets-099ac00/poster/{file}` and `/events-assets-099ac00/poster-vertical/{file}` paths. A cache miss reads the poster from the upstream bucket. |
| Worlds content server `worlds-content-server`. The scheduled mirror reads `/index`, `/world/{name}/{about,scenes,settings,permissions}` and scene files. With `READ_THROUGH_ENABLED` and a Worlds source set, a world with no held scenes can fill on `/about` or an unfiltered `/scenes` independently of the schedule. A CID miss on the Content and Worlds mounts can use `WORLDS_CONTENT_MIRROR_SOURCE` after `SYNC_SOURCE`. `WORLDS_READ_THROUGH_TRUST_UPSTREAM_GRANTS` controls acceptance of a deployment grant asserted by the source during a fill. Status: mirror | `services/catalyst/worlds/src/mirror.rs`, `worlds/src/mirror_catalogue.rs`, `worlds/src/mirror_reconcile.rs`, `worlds/src/mirror_upstream.rs`, `content/src/read_through.rs` | `@decentraland/apis` | Move publishing and permission changes to the node. Verify local reads, access checks and expected misses with the origin unreachable. [Disable the Worlds source](#worlds-isolation-and-manual-imports) and import wanted data manually. |
| Communities `social-api` (`/v1/communities`). The mirror posture supplies `COMMUNITIES_UPSTREAM_URL` for the job and the `catalyst communities mirror` command. The command also accepts `--upstream-url` and needs a configured source. Off in dev. Status: mirror | `services/catalyst/social/src/communities/mirror.rs` | `@decentraland/apis` | Import the catalog and [copy its thumbnails](../tooling/migration/README.md), verify local reads and membership authority, then disable the communities mirror. |
| Banned-name policy `dcl-lists` (`POST /banned-names`, every 15 minutes). `EXPLORER_LISTS_SOURCE_URL`. Worlds reads the effective banned names. Status: mirror | `explore/src/api/lists.rs`, `worlds/src/core/names.rs` | `@decentraland/apis` | Publish ban additions and lifts through local authority and verify the public list and Worlds checks with the origin unavailable. |
| Curated points of interest (`POST /dcl-lists/pois`). The node uses stored parcels and operator edits for both the list and derived place categories. Status: served by the node | `explore/src/api/lists.rs`, `explore/src/places/poi.rs` | `@decentraland/apis` | The server uses [manual POI publication](../tooling/migration/README.md#curated-points-of-interest). Explorer's direct default still reads the upstream, as listed under direct client reads. |
| Explorer wallet denylist `config` (`/denylist.json`, every five minutes). `EXPLORER_DENYLIST_SOURCE_URL`. The node serves the mirrored wallets with local overrides and checks the effective set for referral eligibility. Status: mirror | `explore/src/api/denylist.rs`, `social/src/communities/referral.rs` | `@decentraland/apis` | Adopt the effective set into local authority and verify that additions and removals reach the route and referral check with the origin unavailable. |
| Comms wallet denylist `config` (`/denylist.json`, five-minute cache on admission, with the node's local overrides). `DENY_LIST_URL` or `DENYLIST_JSON_URL`. Status: mirror (the dev mirror profile leaves both unset) | `comms/src/deny_list.rs`, `comms/src/archipelago/mod.rs` | `@decentraland/apis` | Admission reads an authoritative policy with equivalent wallet coverage, update and removal bounds, and tested startup and refresh failure behavior. |
| Content moderation `asset-bundle-registry` (`/denylist`, every 120 seconds). `DENYLIST_URLS`. Content retains one stored snapshot per URL and applies those IDs alongside operator denials. Status: mirror (the dev mirror profile leaves this setting unset) | `content/src/denylist.rs`, `src/serve.rs` | `@decentraland/apis` | A local policy preserves the effective content denials and propagates additions and lifts through content and blob checks, including on cold replicas and after restart. |
| Registry moderation feed `asset-bundle-registry` (`GET /denylist`, fresh upstream GET including for HEAD, with identical anonymous polls sharing a pending read in its first second, per replica). `EXPLORER_REGISTRY_DENYLIST_SOURCE_URL` (inherits `EXPLORER_REGISTRY_SOURCE_URL` if omitted). The node merges the response with operator denials. Status: mirror | `explore/src/api/registry.rs` | `@decentraland/apis` | Publish the complete denylist from local authority with compatible records. Verify that pollers receive additions and lifts, and that a failed read cannot publish a partial success. |
| Scene lease authorizations `decentraland.github.io` (`/linker-server-authorizations/authorizations.json`, five-minute cache). `LEASE_AUTHORIZATIONS_URL`. The gatekeeper evaluates lease plots, holders, dates and development-only entries. Status: mirror (the dev mirror profile leaves this setting unset) | `comms/src/gatekeeper/admission/scene_policy.rs`, `comms/src/gatekeeper/moderation/maintenance.rs` | `@decentraland/apis` | A local authority preserves the active grants and their expiry and revocation, with admission and moderation checks exercised on failure and restart. |
| Explorer flags `feature-flags` (`/explorer.json`). The [shared publisher](adr/2026-12-15-shared-feature-flags.md) uses `EXPLORER_FEATURE_FLAGS_SOURCE_URL`. Every replica applies local overrides, including with mirrors disabled. | `explore/src/api/flag_publisher.rs` | `@decentraland/apis` | No target yet |
| Event Foundation names `feature-flags` (`/events.json`). `EVENTS_FEATURE_FLAGS_URL` enables publication independently of `EXPLORER_MIRRORS_ENABLED`. The shared publisher uses the site origin and the optional `X-Address-Hash` from `EVENTS_FEATURE_FLAGS_USER_ID`. Event reads refresh stored names every five minutes. Status is mirror. | `explore/src/api/flag_publisher.rs`, `explore/src/events/foundation.rs` | `@decentraland/apis` | No target yet |
| Asset-bundle registry `asset-bundle-registry` (`/entities/{active,versions,status}`, `/worlds/{name}/manifest`, `/queues/status`). `EXPLORER_REGISTRY_METADATA_SOURCE_URL` (inherits `EXPLORER_REGISTRY_SOURCE_URL` if omitted). Status: mirror | `explore/src/api/registry.rs` | `@decentraland/apis` | Blank: the node answers from its own rows ([registry ADR](adr/2026-12-25-registry-local-reads.md)), with `ASSET_BUNDLES_DIR` set and `ABGEN_UPSTREAM_AB_CDN` or `ABGEN_RESULT_CDN` holding the conversions of its active entities, those synced from other nodes included |
| Asset-bundle CDN `ab-cdn` (`/{key}`). `ABGEN_UPSTREAM_AB_CDN`. Status: mirror | `explore/src/api/ab_cdn.rs` | `@decentraland/apis` | Empty: every object comes from this node's cache and abgen (`config/src/explore.rs`). `AB_CDN_STORE_ON_REQUEST=false`: requests store nothing, for when the conversion job is the only publisher |
| Satellite map JPEGs at `/satellite-maps/sections/{sx},{sy}/{version}/{level}/{x},{y}.jpg` and `/satellite-maps/manifest.json`. Status: locally published with upstream fallback | `explore/src/api/satellite_maps.rs` | `@decentraland/apis` | `SATELLITE_MAPS_PUBLISHED_DIR` serves retained Bevy captures and overlays local section versions on the manifest. With `AB_CDN_ENABLED` and `SATELLITE_MAPS_UPSTREAM_URL`, Catalyst also reads the upstream KTX2 tiles at their current section versions and caches converted JPEGs in `<AB_CDN_CACHE_DIR>/satellite-maps` under `SATELLITE_MAPS_CACHE_MAX_BYTES`. The map's base chunks are read at `/satellite-maps/base/{version}/{col},{row}.jpg` from the set the upstream manifest names, or, while it names none, from `SATELLITE_MAPS_BASE_SOURCE_URL` at the commit `SATELLITE_MAPS_BASE_SOURCE_VERSION` (the mirror posture sets both; island and journey set neither). See [publisher setup](../infra/containers/README.md#genesis-city-satellite-images). |
| Imposter CDN `bevy-imposters.dclregenesislabs.xyz` (`/imposters/v{version}/{level}/{x},{y}.{key}.zip`). `BVIMPOSTERS_UPSTREAM_URL`, `BVIMPOSTERS_REALMS`. Status: mirror | `explore/src/imposters/mod.rs` | `@decentraland/apis` | Temporary. Removed once bake-on-miss (`BVIMPOSTERS_BAKE_ENABLED`) runs with the `impost` renderer shipped in the node (#1711) |
| Marketplace trades `marketplace-api` (`/v1/trades`, `/v1/trades/{id}`). `TRADES_SYNC_UPSTREAM_URL`. Status: mirror | `services/catalyst/shop/src/market/trades.rs` | `@decentraland/apis` | The node becomes the system of record for trades and `TRADES_SYNC_UPSTREAM_URL` is blanked ([trades and relay cutover](#trades-and-relay-cutover)) |
| Creator coupons `marketplace-api` (`/v3/catalog/unified?discounted=true&listingType=primary`: the coupons its discounted listings carry). `COUPONS_SYNC_UPSTREAM_URL`, the API's base (the path is appended), e.g. `https://marketplace-api.decentraland.org`; the import also needs `DATA_WRITES_ENABLED` and a `TRADE_RPC_URLS` entry for the coupon's chain. Each coupon is verified as `POST /v1/coupons` verifies one before it is stored, and only what its signature covers is stored. Status: opt-in, no posture or dev profile sets it | `services/catalyst/shop/src/coupons/sync.rs` | `@decentraland/apis` | Creators sign their coupons on this node and `COUPONS_SYNC_UPSTREAM_URL` is blanked |
| Meta-transaction relay forward `transactions-api` (`/v1/transactions`), used when the relay has no signer of its own. `TRANSACTIONS_UPSTREAM_URL`; a Polygon mainnet relay (`COLLECTIONS_CHAIN_ID=137`) refuses to start with it. The `testnet` dev profile sets it when `.cache/dev/relayer.key` is absent or empty. Status: testnet only | `services/catalyst/shop/src/evm/` | `@decentraland/apis` | Mainnet relays sign with their own relayer ([trades and relay cutover](#trades-and-relay-cutover)); the testnet profile forwards until the testnet API retires |
| Subgraphs `subgraph` (the two collections graphs for the served chains and the marketplace graph). `ETH_COLLECTIONS_SUBGRAPH_URL`, `MATIC_COLLECTIONS_SUBGRAPH_URL`, `MARKETPLACE_SUBGRAPH_URL`. The mainnet mirror posture leaves `MARKETPLACE_SUBGRAPH_URL` unset and keeps the collections graphs for the lambdas catalogue's fallback. The Polygon collections graph also feeds historical curation repair. Testnet mirrors keep all three inputs. Status: mirror | `chain-index/src/graph.rs`, `shop/src/market/curation_attestation.rs` | `@decentraland/apis` | LAND permissions come from the land-authz index. LAND listings read the marketplace indexes once they publish (`config/src/shop.rs`). DCL NAMEs read the NFT index on a node that walks it (`chain-index/src/names.rs`). The catalogue reads the collections index on Polygon mainnet or Amoy and on Ethereum mainnet. The Builder reads curation decisions from the committee and collections indexes, the third-party registry from the registry index, and rarities from the rarities-with-oracle contract. Retire the collections graphs once cold and recovery reads are covered and the historical curation repair has finished. |
| Third Party Registry (the node's Polygon chain). `MARKETPLACE_THIRD_PARTY_REGISTRY_INDEX_ENABLED` is on under the mirror posture. | `shop/src/market/third_party_registry.rs`, `shop/src/market/third_party.rs` | `@decentraland/apis`, `/create` | The local index supplies approved providers and on-chain slot counts to every provider route, to the third-party wearables of a holder and to the Builder, on whichever Polygon chain the node indexes; they read no registry subgraph and answer 503 while the index has no current publication. Builder still accounts for pending item reservations. |
| NFT worker `nfts` (`/wallets/{owner}/networks/{network}/nfts`). `NFT_WORKER_BASE_URL`; mirror refuses to start without it. Status: mirror | `shop/src/market/third_party.rs` | `@decentraland/apis` | No target yet. When it is unset, holdings are read over JSON-RPC |
| OpenSea fallback `opensea` (`/api/v2/chain/{chain}/contract/{contract}/nfts/{id}`). `OPENSEA_FALLBACK_URL`. Status: mirror | `explore/src/opensea.rs` | `@decentraland/apis` | No target yet |
| Profile images `profile-images` (`/entities/{entity}/{face,body}.png`). `PROFILE_IMAGES_ORIGIN_URL`, asked before the `catalyst profile-images` worker draws; with it set, the worker draws only the profiles no `SYNC_SOURCE` peer holds. Status: mirror | `social/src/profile_images/origin.rs` | `@decentraland/apis` | Verify both face and body coverage with the origin disabled, including a new avatar and a cache miss. The worker can skip peer-held profiles while an origin is set. |
| Media convert remote sources: mirrored place and event images on the peers' `/content/contents/...`. `MEDIA_CONVERT_REMOTE_SOURCES`. Status: mirror | `social/src/media/` | `@decentraland/apis` | No target yet |
| Chat translation (`/translate`). `TRANSLATE_BACKEND_URL` names a standalone LibreTranslate-compatible engine only when an operator sets it; no posture supplies an address. Status: inactive by default | `services/catalyst/social/src/media/` | `@decentraland/apis` | Keep the engine separate from the node's translation hostname, including after a DNS cutover |
| Creators chain reads `rpc` (`/polygon`, `/amoy`, `/mainnet`, `/sepolia`), and the Polygon entry a wallet adds (`wallet_addEthereumChain`), which the wallet keeps and sends through after the page is gone. `RPC_URL`, `MATIC_RPC_URL`. Writes go through the serving node's `/transactions-api/v1`. Status: production (browser) | `apps/sites/src/data/lib/creators/auth/`, `chain/` | `@decentraland/web-applications` | Reads go through the node's relay (`/rpc/<network>`) once it admits every method they send; the add-chain entry stays external ([serving node ADR](adr/2026-12-08-web-consumes-its-serving-node.md)) |
| Creators credits and the signing clock: the serving node's `/credits` (`/users/{address}/credits`, `/credits/packs`, `/credits/orders`, `/credits/authorize-publication`) and, for its clock, its `/lambdas/status`. The fee's CreditsManager is the one the Shop settles through: the registry deployment of the network the creators environment names (`MATIC_CHAIN_ID`: Polygon on production and staging, Amoy on development), overridden for the configured chain by the [Sites settlement settings](../infra/containers/README.md#shop-settlement). A node whose `CREDITS_MANAGER_CONTRACT` is another one answers 503 and the fee is paid in MANA. Status: served by the node | `apps/sites/src/data/lib/creators/` (`credits.ts`, `creditPacks.ts`, `auth/serverClock.ts`), `services/catalyst/shop/src/credits/` | `@decentraland/web-applications` | Done. The site no longer needs `CREDITS_SERVER_URL`. Catalyst accepts it as an optional [flag audience check](adr/2026-12-15-shared-feature-flags.md). |
| Creators previews and campaign hint: the item preview iframe and `cms-api` (the campaign tag hint). The creators previews draw with the Bevy preview this site serves at `/avatar-preview/`; a page mounts `wearable-preview` (`unity=true`) only after a Bevy frame failed to start on it, with the `unity-wearable-preview` flag on and a capable device (`pickRenderer`). `WEARABLE_PREVIEW_URL`, `CMS_API_URL`. The preview iframe (the Bevy preview, or the `wearable-preview` fallback) reads a published item's stored files itself; Chrome's Local Network Access blocks it from reaching a builder on this machine or a private address unless the page delegates the permission, so the iframe is given `local-network-access` (and `local-network`, `loopback-network`) only when the builder's host is local. The builder-api, relay, marketplace-api, content, lambdas and social RPC of `/create` are the serving node's ([serving node ADR](adr/2026-12-08-web-consumes-its-serving-node.md)). Status: production (browser) | `apps/sites/src/data/lib/creators/` (`campaign.ts`, `pickRenderer.ts`), `features/creators/components/WearablePreview/`, `features/creators/hooks/usePreviewRenderer.ts` | `@decentraland/web-applications` | `wearable-preview` goes, with `WEARABLE_PREVIEW_URL` and the `unity-wearable-preview` flag, once that flag is off in production and no open avatar-preview parity row affects a creators page; the hint moves with the node's CMS |
| Shop Unity fallback: `wearable-preview` (the item preview iframe, `unity=true`). The Shop, and the profile page's avatar (`/profile/<address>`), draw with the Bevy preview at `/avatar-preview/` on every device with WebGL; only after Bevy failed (it did not load, stayed silent for 45 s, or errored), with the `unity-wearable-preview` flag on and a device `pickRenderer` calls full, does a page mount this iframe. Promo tiles, the NAMEs hero's live avatar and the navigation profile menu's portrait never do: they draw with Bevy or keep their still picture. Status: production (browser) | `library/shop/detail/lib/frameRenderer.ts`, `library/ui/apps/shop/preview/`, `apps/sites/src/features/shop/detail/`, `apps/sites/src/features/profile/ProfileOverviewScreen.tsx` | `@decentraland/web-applications` | Removed when the fallback is no longer needed |
| Testnet upstreams: `contracts` (`/addresses.json`), `transactions-api.decentraland.zone` (`/v1/transactions`), and the `.zone` peer, marketplace and subgraphs of the `testnet` profile. Status: dev-only | `tooling/dev.py` (`testnet_env()`); `shop/src/evm/mod.rs`, `shop/src/evm/upstream.rs` | `@decentraland/infra`, `@decentraland/apis` | No target yet |
| `/play` HUD services (realm provider, peer, places, events, map, marketplace, social, notifications and the rest). The HUD defaults to this deployment's gateway (`GATEWAY_PREFIXES`). It reaches `.org` or `.zone` only on a Decentraland origin, with the trusted `?baseDomain=`, or without `__DCL_PUBLIC__` (standalone). Status: inactive by default | `apps/bevy-explorer/src/play/lib/baseDomain.ts` | `@decentraland/web-applications` | Already served by the gateway prefixes; the exit is removing the `.org`/`.zone` fallback |
| Scene editor host: `worlds-content-server`, comms gatekeeper, storage and multiplayer on `.org` or `.zone`, and `creators-data` (`/v2`). Offered only on loopback, or on Decentraland hosts with `editor-features=experimental`. Status: dev-only on dcl-one deployments | `library/explorer-core/features/editorHost/source.ts`, `editorHost/config.ts` | `@decentraland/web-applications` | No target yet. The node has `/worlds-content-server`, `/comms-gatekeeper` and `/world-storage`, but no document moves the editor host to them |
| `@dcl/sdk-commands`: `peer` and `peer.decentraland.zone` (`/lambdas/contracts/servers`, `/content/entities/active`, `POST /content/entities`), `feature-flags.decentraland.zone`, `rpc/mainnet`. `DCL_CATALYST` (default `https://peer.decentraland.org`), others hardcoded. Status: production (creator CLI) | `library/js-sdk-toolchain/packages/@dcl/sdk-commands/src/` | `@decentraland/infra` | `apps/dcl-scene-cli` replaces the package; no per-endpoint target |
| Bevy Explorer E2E against `decentraland.zone` and `peer.decentraland.zone`. `vars.DCL_E2E_BASE_DOMAIN`, `vars.DCL_E2E_REALM`. Runs on the `ci:e2e` label, nightly or by hand. Status: CI-only | `.github/workflows/bevy-explorer-e2e.yml`, `apps/bevy-explorer/e2e/driver/target.ts` | `@decentraland/client` | No target yet |
| Direct client reads of `dcl-lists`. Explorer's default base domain off Sites composes the `dcl-lists` host for POIs. An explicit gateway routes the list through the node. Creator Hub's production and development environments read banned names from the corresponding Decentraland hosts. Its `dcl-one` environment reads the node's `/dcl-lists` mount. Status: production (client) | `rendering/bevy-explorer/source/crates/common/src/base_domain.rs`, `library/explorer-core/features/map/mapApi.ts`, `apps/creator-hub/packages/creator-hub/renderer/src/config/env/` | `@decentraland/client`, `@decentraland/web-applications` | Node-targeted clients use the node's list routes. Retire the direct defaults when the supported client environments target a node serving current lists. |
| Bevy Explorer loading-time check against the live web client: `decentraland.org` (`/play`) and `realm-provider-ea.decentraland.org` (`/main`). `DCL_E2E_WEB_URL`, `DCL_E2E_BASE_DOMAIN`, `DCL_E2E_REALM`. Runs three times a day or by hand while the `BEVY_EXPLORER_LOADING_TIME` repository variable is `true`, off by default. Status: CI-only | `.github/workflows/bevy-explorer-loading-time.yml`, `apps/bevy-explorer/e2e/scripts/loading-time.ts` | `@decentraland/client` | No target yet |
| Shop parity and trade journey harnesses: they record live traffic to the Shop's services and use `rpc` (`/mainnet`, `/amoy`, `/sepolia`). Run by hand; CI runs only their offline tests. Status: dev-only | `tooling/shop-parity/lib/services.mts`, `lib/session.mts`, `tooling/shop-trade-journey/lib/wallet.mts` | `@decentraland/web-applications` | No target yet |

Not listed: human links, canonical and sitemap URLs, URLs written into responses that the node does not fetch, mocks and fixtures, and third-party services (CoinGecko, publicnode, thirdweb, Segment and others).

### Trades and relay cutover

This is the order in which a production node stops relaying through transactions-server and stops reading trades from
marketplace-server. Step 1 is a precondition of step 2's deploy, and it must land before transactions-server retires.

1. Before deploying any build that carries the relay check, on a Polygon mainnet node (`COLLECTIONS_CHAIN_ID=137`):
   - provision the relay's own signer: `OZ_RELAYER_URL`, `OZ_RELAYER_ID` and `OZ_RELAYER_API_KEY`, or
     `META_TX_BROADCAST_ENABLED=true` with `RELAYER_PRIVATE_KEY_FILE` and `RPC_ENDPOINT_POLYGON`;
   - unset `TRANSACTIONS_UPSTREAM_URL`.

   The check runs at every start, whether or not the relay is used: a build that carries it refuses to start the
   whole node while the variable is set. From here on, the node pays the relayed gas. Set `RELAYER_MAX_FEE_PER_GAS_WEI`
   and `MAX_GAS_PRICE_ALLOWED_IN_WEI`, without which the direct signer is uncapped, and alert on the relayer
   account's balance. The relay first uses the enabled `dapps-max-gas-price-allowed` variant's wei
   payload (a decimal string) from Shop's live `SHOP_FEATURE_FLAGS_*` snapshot. When the
   flag is off or absent, the variant is not enabled, or the variant has no payload value, it uses
   `MAX_GAS_PRICE_ALLOWED_IN_WEI`. A present payload value that is not a wei amount refuses relay requests
   with 503. The snapshot's existing refresh, local override and stale-answer rules apply. The network-gas
   ceiling is separate from the direct signer's signed fee cap.

   Creator setup calls pass the network-gas ceiling: `createCollection` on the chain's CollectionManager
   naming its CollectionFactoryV3, MANA `approve` of that CollectionManager, and `setMinters` granting or revoking
   the CollectionStore minter permission on a catalogued collection running recorded collection code. Calls
   are recognized from the signed inner call on Polygon and Amoy; anything else keeps the ceiling. Signature
   verification, the contract allowlist, the wallet quota, simulation and the direct signer's fee cap
   (`RELAYER_MAX_FEE_PER_GAS_WEI`) still apply to them.

   Simulation uses the broadcaster captured for dispatch: the direct signer's address or the configured
   OZ relayer's address (`GET /api/v1/relayers/{id}`). The OZ address is cached for five minutes and
   concurrent requests share one read. A failed read reuses the last address read and is not repeated
   for five seconds; with no address ever read the request is refused before quota. Testnet upstream
   forwarding leaves broadcaster simulation to that server.

   Both relay mounts share one process-local limit of `RATE_LIMIT_MAX_REQUESTS` (30) requests per client in
   a fixed `RATE_LIMIT_WINDOW_MS` (60000) window; both must be positive integers. A refused request gets
   `Retry-After` in whole seconds, rounded up. IPv6 clients are grouped by /64. A client is a public socket
   peer, or the public `X-Real-IP` of a peer in `HTTP_TRUSTED_PROXY_CIDRS`. A request from an unlisted
   private or loopback peer, or one whose trusted proxy forwards no address or a private one, names no
   client and is not burst-limited; the first such request, on this or another limit per client, logs one
   warning naming `HTTP_TRUSTED_PROXY_CIDRS`. Windows start when the relay state is created; replicas have
   independent limits. This is separate from the atomic per-wallet daily quota. Exhausted authenticated
   wallets are refused before gas reads and simulation, with the reservation still enforcing the quota
   under concurrency.

   A signature matching the preceding or following nonce is still refused with `code=invalid_transaction`
   and `reason=stale_meta_transaction_nonce`, plus decimal `expectedNonce` and `signedNonce`. Other invalid
   signatures receive no nonce-race reason. `not_sent=true` remains the retry-safety signal; a throttled
   named approval request omits it because that request's earlier relay outcome has not been read.
   See [relay metrics](../services/catalyst/docs/metrics/relay.md) for operational signals.


   Collection admission reads the dynamic `shop.collections` catalogue in Catalyst's PostgreSQL
   (`DATABASE_URL`). The collections index folds chain events into that catalogue; where the mirror owns
   it, the mirror refreshes it from the configured collections subgraph. Publication means the index has
   exposed a consistent processed snapshot, tracked in `shop.collection_projection` and `shop.chain_cursor`,
   not that the catalogue is a file or frozen. The relay checks this readiness, membership and recognized
   collection code; a new collection becomes eligible once the owning source has processed it. The separate
   configured contract-address list (`CONTRACT_ADDRESSES_URL` or the bundled JSON) is another admission path.
2. Deploy a build that stores each V3 trade's digest (`shop.trades.trade_digest`) and run `catalyst schema migrate`.
   Every route that lists, prices or reports trade status waits for the trade-events index to be current on both
   networks (`MARKETPLACE_TRADE_EVENTS_INDEX_ENABLED`).
3. Open local writes (`DATA_WRITES_ENABLED=true`). This is the node's data-plane write switch, not a trades switch.
   Besides the trades and coupons signed into the node, it opens the relay (`POST /v1/transactions`), NAME custody,
   rentals listings, the presence archive, lists and picks, cancellations, moderation, outfits and subscriptions. The trades mirror keeps copying marketplace-server's trades meanwhile, and a trade signed into
   either side is served.
4. Freeze marketplace-server's trade writes and record the moment as T (UTC). Point every client's `POST /v1/trades`
   at the node and stop marketplace-server from accepting new trades.
5. Run the final marketplace-server import (`tooling/migration`, step `trades`) after T. It promotes the mirrored
   copies to local authority and carries upstream's digests. Check T against it: `migrate.py status` shows a
   completed `trades` walk that started after T, and marketplace-server holds no trade created after T.
6. Blank `TRADES_SYNC_UPSTREAM_URL`. The node then reads its own trades only (local authority). A mirrored row the
   import did not promote counts only within the trades freshness budget.
7. Check the result:
   - `/v1/trades-mirror` records no new pass.
   - The trade-events index is current on both networks.
   - Digest coverage: count the V3 trades that still have no digest their signature recovers the signer over
     (`shop.trade_chain_state.digest_failed_at` set). These are left out of the listings. Compare the node's open
     listings with marketplace-server's at T. Those trades are the expected difference; they must be few and each
     one accounted for.

Rollback:

- **Before step 6:** set `DATA_WRITES_ENABLED=false`, which closes the relay and every other data-plane write too.
  Re-enable marketplace-server's trade writes, and point clients' `POST /v1/trades` back at it. The mirror never
  stopped, so every trade marketplace-server holds is still on the node. The reverse does not hold: trades signed
  into the node since step 3 exist only on the node, and their signatures stay valid on chain. List the node's own
  trades created since step 3 that marketplace-server does not hold (compare `hashed_signature`), then import them
  into marketplace-server or have their sellers cancel them.
- **After step 6:** do the same, and restore `TRADES_SYNC_UPSTREAM_URL`.
- **Step 1, on a Polygon mainnet node:** there is no rollback by environment variable. Restoring the forward means
  redeploying a build from before the relay check. A testnet relay can forward again by setting the variable.

## The web Explorer (`/play`)

`web-install` imports our verified Bevy web build (`/play/sites-play.json`):

```sh
gh auth login   # import CI artifacts, or build locally:
nix develop .#wasm --command make bevy-web && python3 tooling/fetch-play.py --from-build apps/bevy-explorer/dist/web
gh workflow run bevy-explorer-ci.yml --ref main   # no matching or expired artifact
```

See [production rules](../infra/containers/README.md#sites-explorer-build-input).
`/play` runs the movement scene the imported build carries (`/play/movement-scene/`), with no
fallback to the world: if the imported build has no `movement-scene/`, that path answers 404 and
the player cannot move. Import a current build again with either command above.
`/play/app.html?mock=1` runs the HUD without the WebGPU engine.

### Live files check

`tooling/bevy-live-files.py` checks that a site serves the engine files of the build its
`/play/sites-play.json` records. It downloads every `engine/` file the record lists twice: once
with the `Accept-Encoding` Chrome sends (`gzip, deflate, br, zstd`), decoded, and once
uncompressed, since a CDN keeps one copy per encoding. Each body's sha256 must equal the record's.
In HTML files it first removes the Cloudflare Web Analytics beacon the edge adds. A file that
differs, or one it cannot fetch or decode, exits 1; `--report <dir>` writes `results.json`
(`differ`, `unchecked`) and `summary.md`. Decoding `br` needs the `brotli` package and `zstd`
Python 3.14.

```sh
python3 tooling/bevy-live-files.py --base-url https://dcl.dev --report report
```

`.github/workflows/bevy-explorer-live-files.yml` runs it every hour, or by hand with another
base URL, on a hosted runner with no secret. A file that differs opens one issue, or comments on
the open one; a check that could not run does the same on an issue of its own.

### A scene as its owner

Preview refuses the signed requests of the admin tools (Cast, Stream, admins and bans). To try them,
publish the scene to the stack as the personal world of a throwaway owner and enter it in `/play`:

1. Start the stack with `FOUNDATION_DEV_PROFILE=offline`, set `"personal_worlds": 5` in
   `.cache/dev/settings.json`, then `foundation-dev down` and `up`.
2. Import a web build of this checkout, as above, so `/play` runs the engine under test.
3. Build the scene (`npm install`, `npx sdk-commands build`, or a flag below) and publish it:

```sh
pnpm --dir apps/sites drive:scene-world --scene <scene folder> [--checkout-sdk | --checkout-builder] [--drive < commands.txt]
```

Without a flag the command publishes the bundle already in the scene folder.
`--checkout-sdk` builds a copy under `.cache/dev/scene-world/` with `library/js-sdk-toolchain`'s
packages (`make install build` there first) and the scene's own `npx sdk-commands build`.
`--checkout-builder` builds that copy with this checkout's `dcl-scene-cli` instead (`cargo build
--release --locked -p dcl-scene-cli` in `services/catalyst`, then `init --node-modules-only` when the
copy's vendored packages are missing or out of date, and `build --built-in`), and prints which binary
built it; use it to try a change to `apps/dcl-scene-cli`, `library/dcl-scene-build` or
`library/dcl-scene-authoring` in the game. `DCL_SCENE_CLI` names another binary, which may predate
the checkout; a `dcl-scene-cli` on the PATH is never used. A scene without `@dcl/sdk-commands` or
`@dcl/hashing` in its `node_modules` is then published with the checkout's, built by `make install
build` in `library/js-sdk-toolchain`. The two flags exclude each other. The owner's key stays in
`.cache/dev/scene-owner.json` for a week. The command waits until the gatekeeper names the owner an admin and prints the world and
its `/play` URL. A page opened before a new deploy keeps the old scene id, which the admin check
refuses, so open a new one. `--drive` opens that URL in Chrome through
`local-harness/web-driver`, signs in as the owner with `/hud_login` and runs the commands on stdin:
console commands (`/click_at`, `/media_state`), `sleep <seconds>`, `screenshot <file>` and `log`, one
JSON line each. A scene's video host must be in its `scene.json` `allowedMediaHostnames`.

## Serving over HTTPS

The stack listens on loopback and advertises loopback. To reach it as other
browsers and the native Explorer do, put a TLS front on its own origin:

```sh
FOUNDATION_DEV_PUBLIC_ORIGIN=https://dev.example.test:5443 \
FOUNDATION_DEV_TLS_CERT=~/certs/dev.example.test.pem FOUNDATION_DEV_TLS_KEY=~/certs/dev.example.test-key.pem \
foundation-dev up        # first startup; later: foundation-dev origin … while stopped
```

The front terminates TLS on the origin's port and forwards, with WebSocket
upgrades: `/ws` to the API (+0), `/rtc` to LiveKit (+4), everything else to
Sites (+2), whose dev server proxies the API routes and serves `/play`. The
realm then advertises the origin (`PUBLIC_URL`, the comms adapter, LiveKit's
client URL), and Vite accepts the origin's host and its subdomains. Pulse's WebTransport is UDP,
which the front cannot carry: the web Explorer dials the page's host on the
origin's port (7743 when the origin names none), so Pulse listens there on every
interface, presenting the given certificate and key (mkcert, or the front's
own). Without them it presents its self-signed certificate for the host, and
`status` prints the Chrome flags. Native clients (the desktop Explorer, the Unity
client) dial ENet on UDP 7777 of `pulse-server.<base domain>`, so Pulse also
listens there on every interface; point that name at the machine. `pulse_enet_port`
in the settings moves it for a second stack on the machine. `foundation-dev env` adds
`FOUNDATION_DEV_PUBLIC_URL`. The API trusts the forwarded client address and
`x-original-path` from the front, its loopback peer (`HTTP_TRUSTED_PROXY_CIDRS`, see
[the gateway](../infra/gateway/README.md)), so the `/contents` rate limit, the
transaction relay's burst limit and the deploy and referral quotas count per client; a front that drops
`X-Forwarded-For` leaves every client sharing one bucket.

## Focused tests

Run from the root with the relevant packages installed. The default compares
the working tree with HEAD, including staged changes and new, non-ignored files.
It runs against the files on disk. A renamed file contributes both paths.

```sh
make test-affected PLAN=1
make test-affected
make test-affected FILES='library/shop/cart/store.test.ts apps/sites/src/features/shop/cart/store.test.ts'
make test-affected FILES=services/catalyst/shop/src/market/catalog.rs PLAN=1
make test-affected FILES='apps/sites/src/routes/routes/$slug.loader.test.ts' PLAN=1
make test-affected BASE=origin/main PLAN=1
```

`FILES` selects specific current paths relative to the repository root.
In a POSIX shell, single-quote paths containing `$` as shown above. Make
preserves the literal dollar sign.
`BASE` compares the working tree against the merge base of HEAD and the named
ref, including committed changes. Pick the actual target branch, for example
`upstream/main` in a fork. Use one option at a time. `PLAN=1` prints each test
or filter and the paths that selected it without building or running tests.

- Sites, Play and shared UI use their installed Vitest runners. The selector
  looks for changed tests, adjacent tests named after the source and literal
  references from tests. It also knows about several cross-package file readers.
  It runs the selected project directly, including shop-core through Play.
  Sites and Play resolve `@hud-host` and `@shop-host` to the Play host modules.
  The UI components project includes component, gallery and review DOM tests.
  Build contracts, consumer tests and gallery HUD tests need separate checks.
  A selected file with only skipped cases stays pending. A missing result
  fails the group. Matching tests outside the mapped projects appear as
  separate checks.
  Use the package checks separately for generated files, types and other hosts.
- Catalyst workspace Rust files select a library module or integration target.
  The runner builds and lists the selected target before running matching tests.
  The Catalyst root package enables `test-support`. External workspace members
  run from the Catalyst workspace with `-p` to use its pinned Rust toolchain.
  Missing modules, binary-only sources and filters without matching tests
  remain pending. Other filters in the same target still run.
  A root module, custom module path or test in another crate can require an
  explicit Cargo command. Supply the [test services](../README.md#test) when
  needed. A test may skip its service-dependent assertions without them.
  The message router's `livekit_e2e` target enables the `livekit` feature and
  stays pending before compilation when `MESSAGE_ROUTER_LIVEKIT_SERVER_BIN`
  or `CATALYST_TEST_DATABASE_URL` is missing.
- Python tooling selects a changed unittest module or its matching test file.
  Each selected file runs separately and needs at least one passing test.
  Empty files and files with only skipped cases stay pending.

The selector is a first check. Transitive imports, computed paths, shared
setup, schema changes and other workspaces need individual review. A path
without a focused selection is printed for a separate check. The runner reports
each group as passed, pending or failed. A failure leaves the remaining groups
free to run. The command returns a nonzero status after the last group if
anything failed or still needs a separate check.
Markdown under Sites content and `apps/dcl-scene-cli/` needs a separate
check because it can be a build input. Other Markdown is skipped. A clean
checkout has nothing to run.

An invocation selects at most 20 files or Rust filters. A Cargo target with
more than 100 matching cases stops after listing. Narrow a large selection
with `FILES` or run the relevant case directly. Vitest workers, Cargo build
jobs and Rust test threads are each limited to two. Separate invocations can
run concurrently. Each attempted group appends its target, selection count,
elapsed seconds and outcome to `.agent-work/test-affected.jsonl`.

## Validation

```sh
nix develop --command bash tooling/dev-smoke.sh
nix develop --command bash tooling/dev-test.sh [rust|e2e]   # rust: PostgreSQL only
```

Run both in a fresh checkout. `python3 tooling/ci-local.py run [REV]` checks a commit
(default `HEAD`) locally, with the checks its changes since `origin/main` select (images
need Linux or `CI_LOCAL_IMAGES=1`).

`python3 tooling/ci-local.py install` makes ci-local's pre-commit and pre-push checks the
git hooks of every worktree. Each run uses the `tooling/ci-local.py` its worktree has checked
out, so a commit or push on another branch, a fork's included, runs that branch's version.
pre-push also builds and runs the code of each commit it pushes, refs you never checked out
included, so review a fork's commits before you push them, or push with `CI_LOCAL_SKIP=1`.
`CI_LOCAL_SKIP=1` skips the checks; a push then still uploads its Git LFS objects, which
`--no-verify` skips too. Afterwards `git lfs install` stops at the existing pre-push, so the
README's `git lfs install --local && git lfs pull` never pulls: run `git lfs pull` on its
own, and avoid `git lfs update --force`, which puts back the plain LFS hook. To uninstall,
delete `.git/hooks/pre-commit` and `.git/hooks/pre-push`, then run `git lfs update`.

CI runs the Rust suites in `nix develop .#ci`: the toolchain, the services the tests
start and the build tools, without the web and media tools.

Web tests and contracts use `nix develop .#web` with the same Node and pnpm
versions as the default shell. The job restores its own Nix snapshot and
uses Chrome from the Linux runner. Only the Sites job on main saves a new
snapshot. A missing snapshot builds the shell from its pinned inputs.

The `tooling/tests` suite runs in its own job, Tooling tests, beside smoke. It needs
only the dev shell: its PostgreSQL tests start their own clusters with the shell's
binaries. It includes the workflow tests, so the CI gate requires it. The Changes job
also runs some of them on every pull request, because they read files outside the path
list of `development.yml`.

Marking a draft ready still runs Development and Explorer. On the first
ready event, Development can reuse the previous draft's Web checks for the
same PR and merge commit. The previous Development run, its gate and every
expected Web job and test step must have passed on the first attempt. CI gate
links to that run when Web is skipped. If the same draft also passed all
three Linux backend shards and their provisioned checks, the ready run can
reuse the backend step. Both Clippy passes can be reused only when the
same draft also passed the Clippy job with each expected step present once
and successful. The ready run still checks formatting, unused dependencies,
the ENet pin and provisioned auth stress. CI gate links to the original run.
A new merge commit, missing evidence, a fork or the `ci:macos` label keeps
normal scheduling. Choose **Re-run all
jobs** to run the checks again. Smoke and the other jobs keep their usual
selection.

The Rust job sets `FOUNDATION_DEV_DISPOSABLE_POSTGRES=1`. A cluster that
`foundation-dev` initializes with it set runs without durability (`fsync`,
`synchronous_commit` and `full_page_writes` off, `wal_level=minimal`), because
every scratch database a test drops forces a checkpoint. The flag has no effect
on a cluster created without it, so it never weakens a stack that holds data.
Locally, set it only for a checkout whose `.cache/dev/postgres` does not exist yet.

The Rust tests run in three shards per platform (`CATALYST_TEST_SHARD=i/n` for
`tooling/catalyst-test.sh`). Each shard selects its binary and integration test
targets plus the required inventory checks. It skips unassigned Catalyst library
test harnesses when Cargo reports the same features for retained dependencies.
On Linux pull requests with three shards and shard 1 running the provisioned
tests, shards 2 and 3 each verify the complete mandatory Archipelago inventory.
Shard 1 avoids building the jobs, worlds, storage and config test libraries
just to repeat their inventory checks. The ordinary test assignments do not change.

Only the shard that `CATALYST_TEST_PROVISIONED_SHARD` names runs the provisioned
Archipelago tests, after the ordinary tests. The other shards check that the
provisioned tests are present. The job fails if either phase fails. A run
that sets neither variable runs them. The doc-tests run only in the shard that
`CATALYST_TEST_DOC_SHARD` names, or in every shard without it. When the
dependency cache restores anything, from its exact key or a partial match, the
jobs compile through a compiler cache (`sccache` on the GitHub cache) that
holds what that entry does not: the results of the workspace crates, of
dependencies the entry lacks and of the separate `rusty_enet` workspace.
Without a restore, without the tool, or when its server
does not start, they compile as before.

On GitHub-hosted Linux x64, a successful Rust test shard on the first attempt
of a push to `main` can save its debug build and tracked source times. The
key separates shards and four-hour UTC windows. It also covers the checkout
and compiler paths, Nix flake, Cargo configuration, Catalyst workspace
manifest and lockfile, schema, shared database and library inputs, and
timestamp helper. The scheduled cache sweep keeps the newest entry per shard.
A push looks up the key without downloading the build.

Same-repository PRs outside the ready-for-review event can restore an exact
match into a temporary directory. Only unchanged tracked files recover
their recorded times. Cargo still checks freshness, builds changed targets
and runs the normal test selection. A miss leaves the dependency cache in
place. This cache is separate from the check for an already tested draft.

A PR that changes a build or dev-stack input gets a
notice to add the `ci:macos` label: Cargo manifests and lockfiles, build
scripts, toolchain files, `.cargo`, `library/vendor/rusty_enet`, Nix,
`infra/dev`, the Makefile, the dev tooling and
`.github/workflows/development.yml` (`tooling/dev-ci.py`). On `main`,
the Rust tests, smoke and the tooling tests run on macOS, and a new push does
not cancel a running Development run: it waits, replacing any run already
waiting, so each completed run tests every earlier commit and a macOS-only
failure shows up there. A PR labelled `ci:macos` runs them on macOS (label,
then push or reopen; re-running a job does not pick up a new label). A PR runs
the Rust tests only when it changes an input of the Rust job: a file on the
`RUST_INPUTS` list in `tooling/dev-ci.py` (the backend crates and the scene CLI
manifest, the library crates they compile, the schema, the protocol, the API
contract, the toolchain, the dev shell and the test tooling) or a path that a
Rust source names. A new input of the Rust job goes on that list and on the
path list of `development.yml` in the change that adds it; pushes to `main`
always run the Rust tests.

A pull request that explicitly skips Rust and needs full web tests can split
the work if Changes waited at most 30 seconds for a runner. Before checkout,
Changes reads its creation and start times for the current attempt. A missing
timestamp or a failed read keeps the two full jobs. A short initial wait
cannot rule out a later queue, particularly when many PRs arrive at once.

On a qualifying run, two Linux jobs split the Sites unit tests, with three
workers per job. A third runs the Play units and the Sites type and generator
checks. A fourth runs both browser suites and checks Play types. This repeats
setup on two additional runners. Each type check runs once. Other
full runs keep two web jobs, including when selection is unavailable. A
contracts-only run still uses one job.

The Rust tests run in three shards. Each shard sorts
the test binaries by source file and kind and cuts that list by the times
recorded in `tooling/catalyst-test-durations.tsv`, so the three take one list
on any runner (`tooling/catalyst-test.sh`): longest first, each binary goes to
the shard it lengthens least, with the `node_*` and `sockets_*` groups spread
across the shards, and each shard starts its longest binaries first. The scheduler
charges at least one second for each parallel test binary so that even tests
recorded at zero seconds share the linking work across shards. A binary
without a recorded time keeps its place in the byte-order cut (every third from
the shard's own). Refresh the times from a recent `main` run (the `finished in`
of each binary's summary line on Linux) when binaries are added or change much.
Two more labels work the same way: `ci:desktop` builds the Creator Hub desktop
app for macOS, Windows and Linux on a PR and attaches its test builds, and
`ci:linux` builds Linux alone. `release:creator-hub` is read after the merge:
the push to `main` publishes the Creator Hub installers as a pre-release only
when its PR has the label. A draft PR does not run the Explorer test suite and
the headless smoke test; they start when the PR is marked ready for review, or
on the next push with the `ci:engine` label (`tooling/bevy-ci.py`). A draft
still builds the web engine, because the smoke job and the images need it. The
run that starts when a draft is marked ready waits for a run of the same PR
that is still in progress, because the smoke job reads that run's web build.
Until the new run ends, the PR shows the two held jobs of the earlier run as
skipped, and the CI status comment says that a newer run of the commit has not
ended: merge after it ends. The smoke job restores the newest `main` build of
the API and gives each unchanged file the time it had in that build
(`tooling/cargo-mtimes.py`), so Cargo compiles only the crates that a changed
file reaches.

Linux jobs run on `ubuntu-26.04` unless they compile the explorer natively or test what
they compiled. Those run on `ubuntu-24.04`. The uuav runtime set is a Nix build, so its
libraries do not come from the runner image; its macOS leg runs on `macos-26`. The headless
server packages for Linux and the headless smoke test build on
`ubuntu-22.04` (ARM64 on `ubuntu-22.04-arm`), so those packages need glibc 2.35 or newer. macOS jobs run on `macos-15`,
Windows jobs on `windows-2025`; `xlarge` and `16core` where the explorer's test suite and
headless packages need them. The Creator Hub jobs that hold a write permission or a secret
keep `ubuntu-latest`, `macos-latest` and `windows-latest`. Its other Linux jobs run on
`ubuntu-26.04`, and its inspector end-to-end job runs on `ubuntu-24.04`.

## CI runners

A job that holds only read permissions and no secret resolves `runs-on` through a repository
variable `RUNNER_{OS}_{ARCH}_{VERSION}_{SIZE}` that falls back to the GitHub-hosted label
written next to it. Defaults are left out of the
name: ARCH for Windows (x86) and macOS (arm), while Linux always writes `X86` or `ARM`;
VERSION for Ubuntu 26.04, macOS 15 and Windows 2025; SIZE for the standard runner, otherwise
the label's own word (`16CORE`, `XLARGE`). So `ubuntu-26.04` is `RUNNER_LINUX_X86`,
`ubuntu-24.04-16core` is `RUNNER_LINUX_X86_UBUNTU_24_04_16CORE` and `macos-15-xlarge` is
`RUNNER_MACOS_XLARGE`. Unset, the job runs on the hosted label. Set to one of a fork's own
runner labels, every job of that class runs there with the same workflow files, so a fork
chooses per OS, architecture, version and size which jobs it hosts and which stay on GitHub.

Set a `RUNNER_*` variable only to a label whose runners serve one job and are then
discarded. This is a precondition, and the workflows do not check it. The jobs on the
variables run pull request code, a fork's included. The same jobs build what the publishing
jobs release: the web package, the headless packages and the explorer, gateway, APIs and
Sites images go to the package registry, the CDN and the image registry as the artifacts
and outputs of those jobs. A runner that keeps state from one job to the next lets a pull
request change what a later run on `main` publishes. Require approval for the workflow runs
of outside contributors too.

A job that holds a write permission, an `environment` or a secret never follows a variable:
it names its GitHub-hosted label, so its token and its secrets stay off the runners that the
variables name. A job with no permissions block counts as one that holds a write permission.
`tooling/tests/test_dev_workflow.py` fails on a job that breaks this rule.

A step that removes the SDK directories of the hosted image to free disk space runs only on a
GitHub-hosted runner (`runner.environment == 'github-hosted'`), and only when the free space is
below the limit that the step names: the delete takes one to two minutes.

`BEVY_E2E_WINDOWS_RUNNER` stays the separate switch for the GPU scenarios job, the one
privileged job on a variable because GitHub hosts no such machine; its runner must serve no
`RUNNER_*` label. Benchmark laptop registration and job scheduling belong to
`decentraland/performance-testing`. When remote benchmarking is enabled, dcl-one automatically submits eligible builds of PRs labelled `performance-suite` (a temporary limit, until the laptops can take every Explorer PR) through the
[GitHub App dispatcher](../.github/workflows/bevy-explorer-benchmark-dispatch.yml). The job that holds the UI library's Figma file key (`key-scan`
in `ui-library-key-scan.yml`) follows the same rule under its own check, the key reader
policy (`library/ui/figma/test/workflows.test.ts`).

| Variable | Hosted label | Jobs | Workflows |
| --- | --- | ---: | --- |
| `RUNNER_LINUX_X86_UBUNTU_22_04` | `ubuntu-22.04` | 1 | bevy-explorer-headless-build |
| `RUNNER_LINUX_X86_UBUNTU_22_04_16CORE` | `ubuntu-22.04-16core` | 1 | bevy-explorer-ci |
| `RUNNER_LINUX_X86_UBUNTU_24_04` | `ubuntu-24.04` | 4 | bevy-explorer-ci (2), bevy-explorer-scenes, creator-hub-e2e |
| `RUNNER_LINUX_X86_UBUNTU_24_04_16CORE` | `ubuntu-24.04-16core` | 3 | bevy-explorer-ci (3) |
| `RUNNER_LINUX_X86` | `ubuntu-26.04` | 60 | apis-sites-compile (2), apis-sites-images (4), apis-sites-main, bevy-explorer-ci (6), bevy-explorer-ci-status (3), bevy-explorer-e2e, bevy-explorer-headless, bevy-explorer-images (2), bevy-explorer-scenes, cast-presenter, creator-hub-asset-packs (2), creator-hub-build, creator-hub-ci, creator-hub-inspector, creator-hub-lint, creator-hub-tests, creator-hub-typechecking, development (7), gateway-images, message-router, multiplayer-images (2), protocol, rust-deps, scene-insights-images (2), scene-supervisor-images, sdk (3), sdk-release, social-captures, social-voice-release, structure (2), ui-library (3), uuav, wearable-validator (2) |
| `RUNNER_LINUX_ARM_UBUNTU_22_04` | `ubuntu-22.04-arm` | 1 | bevy-explorer-headless-build |
| `RUNNER_LINUX_ARM` | `ubuntu-26.04-arm` | 11 | apis-sites-compile, apis-sites-images, bevy-explorer-images, gateway-images, multiplayer-images, profile-images-benchmark, profile-images-images (3), scene-insights-images, scene-supervisor-images |
| `RUNNER_WINDOWS` | `windows-2025` | 2 | bevy-explorer-e2e, uuav |
| `RUNNER_WINDOWS_16CORE` | `windows-2025-16core` | 2 | bevy-explorer-ci, bevy-explorer-headless-build |
| `RUNNER_MACOS` | `macos-15` | 3 | development (3) |
| `RUNNER_MACOS_XLARGE` | `macos-15-xlarge` | 2 | bevy-explorer-ci, bevy-explorer-headless-build |

A runner named by a variable with an Ubuntu version in its name must run that version: the
explorer binaries built there need at least the glibc of the build host, so a newer host
raises the floor above 2.35 for the Linux headless package and above 2.39 for the binaries
built on Ubuntu 24.04.

```bash
gh variable set RUNNER_LINUX_X86 --body my-linux-runner
gh variable set RUNNER_LINUX_X86_UBUNTU_24_04 --body my-ubuntu-24-04-runner
```
