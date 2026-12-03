# Investigating duplicate analytics events

Start with a countable action. For example, count a player's first verification request in a sign-in attempt, or the first video open for each source category in a loaded scene. Define what starts a **second** occurrence. A retry, a React render and a second scene load have different consequences for those counts.

## Trace the action to the sender

Run these searches from the repository root. Substitute both the wire name and the Rust variant, callback or TypeScript helper for the action under investigation.

```sh
rg -n 'verification_requested|afterEmailVerification' library/ui/apps/hud library/explorer-core apps/bevy-explorer/src/play
rg -n 'Shop Viewed Page|IN_WORLD_SHOP|<host\.ShopPage' library/ui library/explorer-core apps/bevy-explorer/src/play apps/ui3/src rendering/bevy-explorer/source/react-web
rg -n 'FeatureFlagsResolved|Feature Flags Resolved|feature_flags_resolved|MediaStreamOpened' rendering/bevy-explorer/source/crates
rg -n 'attachEngine|queue_item|add_event_with_id|next_batch|send_failed' library/explorer-core rendering/bevy-explorer/source/crates/analytics
```

For each matching producer, record the host, triggering transition, payload, message ID owner and consuming report or webhook. Follow registered callbacks to the component that actually mounts and enum variants to their serialized names. Check early returns, effects on remount, asynchronous fallbacks and state cleared on sign-out or scene teardown. Constants, validators and generated contracts describe a wire without sending it.

| Candidate | What the call path establishes |
| --- | --- |
| Email verification followed by browser signing | The OTP screen and the session controller can run during one sign-in attempt. Trace the `afterEmailVerification` handoff through both browser and native branches. One attempt should contribute one `verification_requested` even when signing falls back. |
| Rejected Events dialog | Open Map, request Events, close Map, then open Events. Only the last request opens Events. The lobby records `events_section_opened` after the modal accepts the request. The [hosted lobby test](../../../../../library/ui/apps/hud/test/hosted/lobby.test.tsx) asserts zero, then one. |
| Two Shop page views | The HUD renders a single `host.ShopPage`. The hosted Play adapter selects the full in-world shop or the HUD shop. A `Shop Viewed Page` in each implementation covers separate executions. Exercise each host before removing a producer. |
| Two parcel wires | `Explorer Move To Parcel` updates engine position on a parcel change. `move_to_parcel` waits for an in-world player and a usable chain, and tracks the last reported parcel per login and realm. Catalyst's badge webhook consumes the latter. Select the wire that matches the question before counting visits. |
| Page and engine both see a click | The page mints a `messageId`; `/track` carries it into the engine batch. A failed send reuses the ID. Two fresh IDs for one button press point back to independent emissions. The engine's event listener omits page-originated events, so inspect the outgoing batch for a combined count. |

## Check the consumer

In the warehouse checkout, record the revision with `git rev-parse HEAD`. Search the source declarations, alias map and final model for the wire name and the key used to deduplicate it.

```sh
rg -in 'feature_flags|performance_report|segment_event_id|row_number' dwh-next/macros/segment dwh-next/models/staging/segment
```

Bevy emits `Feature Flags Resolved` once per session. `initial_loading` with state `feature_flags_resolved` records a startup milestone. To count resolutions across clients, the warehouse parity view needs to map `BEVY_EXPLORER.FEATURE_FLAGS_RESOLVED` to `feature_flags`. Bevy's `feature_flags` is a replay string beginning with `-*` and can include variants. Unity's `featureFlags` is an array. Check both shapes with representative rows before combining per-flag counts. The [consumer contract](parity.md) records the warehouse follow-up.

## Prove the count

Replay the action against a test sender. Assert the wire names, IDs and allowed properties after one action, a retry, and a second genuine action. For purchase tests, use aggregate stages and outcomes. Compare the raw rows and distinct message IDs at each consumer stage to distinguish producer duplicates from repeated deliveries or a join that multiplies rows.

- [Page queue tests](../../../../../library/explorer-core/test/analytics.test.ts) capture a rejected `/track` handoff and compare IDs after replay.
- From `rendering/bevy-explorer/source`, `cargo test --locked -p analytics --lib segment_system::tests` covers the engine batch and listener. Run `cargo test --locked -p analytics --lib media_open` for repeated opens, a fresh scene, and an open in the final Update before scene teardown. The last case also fails if Bevy can schedule the reader before the publisher.
