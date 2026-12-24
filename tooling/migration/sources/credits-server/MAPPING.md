# credits-server -> credits

`run all` excludes this source. Run `run credits-server` explicitly at
cutover. Selecting the `wallet`, `wallet_flag`, `purchase`, `card_dispute` or `ledger`
step also runs `cutover_guard` first.

Pinned at `6b7407ef227af07885fe863123c6dbfb9056d1f7` (migrations through
`1787000000000_usd-purchase-alerts`). Run at cutover with upstream writes
stopped.

| Step | Upstream | Target |
| --- | --- | --- |
| `cutover_guard` | `usd_purchase_intents`, `stripe_orders`, Stripe dispute/refund facts | nothing (refuses the run) |
| `wallet` | `users` | `credits.wallets.has_started_program`, `credits.wallets.enrolled_at` |
| `wallet_flag` | `flagged_wallets` (live `multi-account`) | `credits.wallet_flags` |
| `purchase` | `stripe_orders` + their `user_credits` | `credits.purchases` |
| `card_dispute` | `stripe_payment_disputes` | `credits.imported_card_disputes` (admission), `credits.dispute_wins` |
| `ledger` | USD `user_credits`, SETTLED `usd_purchase_intents` | `credits.ledger`, `credits.wallets` balances |
| `iap_transaction` | `iap_credits` (transaction ids), `user_credits` (USD wallet, cents, time) | `credits.iap_transactions` |
| `iap_account_token` | `iap_account_tokens` | `credits.iap_account_tokens` |
| `studio` | `studios` | `credits.studios` |
| `studio_operator` | `studio_operators` | `credits.studio_operators` |
| `studio_budget_entry` | `studio_budget_entries` | `credits.studio_budget_entries` (each studio's balance) |
| `grant_audit` | `on_demand_credits` for imported USD grants | `ops.admin_audit` and `credits.ledger.admin_audit_id` |

## Known limitations

- **MANA-denominated credits stay outside the node.** Upstream signed each
  one and the CreditsManager contract accepts it until its `expires_at`, so
  importing it would let it be spent twice. After cutover these credits are
  not part of any node balance and the node has no bucket for them: holders
  keep spending them on-chain until they expire, and the node's balance
  shows only USD credits.
- **Only USD-rail in-app (Apple) credits can be clawed back.** USD credits
  granted by an Apple purchase import as ordinary grants, and the
  `iap_transaction` step records each upstream USD-rail transaction as an
  `imported` row with its wallet, cents and upstream time (so the
  per-wallet caps and the node's daily ceiling count it, and an Apple
  refund issued after cutover charges its Credits back from the wallet as
  for a purchase credited on the node). A USD refund before cutover
  carries its reference, time in seconds and actual recovered cents.
  Its ledger debit imports once. A reversal restores only the debit.
  Wallet order history includes imported USD purchases alongside card
  orders and uses recovered cents to distinguish partial and full refunds.
  Wallet-less markers stay out of both the total and the page.
  The source has no direct refund-to-debit foreign key. Match a single
  non-card USD refund by wallet, exact recovered cents and second. Check
  that both source credit IDs match paid ledger rows and that each debit
  is used at most once. Reject missing or inconsistent ledger evidence
  and a token that does not derive from its wallet. Each rescan checks the
  transaction ID, product, owner, cents, purchase time and import debit ID.
  Check the refund fields until the node applies a refund or reversal.
  An empty reference list means no refund yet. A frozen refund retains
  `refund_from_import` until reversed. A local refund adds a reference and
  a reversal retains the references and clears that flag. Never replace
  the resulting local settlement with the source snapshot.
  Historical refunds require reconciliation against Apple before an
  operator can restore the debit. Their local timestamps do not establish
  Apple’s decision order. MANA ones are not imported: any
  other transaction becomes a `refunded` row without a wallet, which a
  refund does not reverse. Either way the node's App Store routes never
  credit an upstream purchase a second time.
- **Order of the App Store cutover.** Stop upstream's App Store routes (the
  notification URL and `/credits/iap/*`) before freezing one consistent
  snapshot for the ledger, transactions and token steps. Require proof
  that all writers including support tools have stopped. Read every step
  from the same immutable snapshot. Compare the complete upstream IDs,
  wallet mappings, grant and debit amounts and refund decisions against
  that snapshot again before setting `APPLE_BUNDLE_ID`. Abort activation
  on any difference. A recent-write check alone cannot exclude writes
  between independent copies. A late missing grant can be issued twice.

## Money

Both sides use 10 USD cents per Credit, so `amount = usd_cents / 10` (one
decimal, exact). Upstream's spendable USD balance is

    SUM(user_credits.usd_cents WHERE USD AND available)
      - SUM(usd_purchase_intents.usd_cents WHERE SETTLED or held)

and the node's `wallets.available` is the signed ledger sum. The ledger step
writes one row per upstream row, all in the `paid` bucket:

| Upstream row | Ledger kind |
| --- | --- |
| USD credit, `credit_source = 'purchase'` | `purchase` |
| other positive USD credit (`grant`, `studio_grant`, `iap`, `sale_proceeds`, `sale_royalty`, `dispute_won`) | `grant` |
| negative USD credit (`refund` claw-back) | `consume` |
| SETTLED intent | `spend` |

`tx_ref` is `credits-server:credit:<id>` / `credits-server:intent:<id>`; a
replay finds it and writes nothing. After inserting, the load recomputes
`available`/`earned_available` for each wallet in the batch from its whole
ledger. Credits sort before debits within a wallet, so a batch boundary never
leaves a partial wallet negative; a wallet whose final balance is negative
upstream fails the CHECK and stops the run.

`cutover_guard` checks the entire set on every run, including a resume.
It always refuses PENDING intents, Stripe orders in processing or crediting,
orders initiated within the last 24 hours, unresolved disputes and
unreconciled dispute or refund facts. By default any EXPIRED intent also
stops the import. Never delete or relabel historical intents.

### Verify expired USD intents

Freeze all upstream writers and payment callbacks, finish reconciliation and
take a fresh snapshot. Keep the promoted Credits index running. Configure
`CREDITS_SERVER_DATABASE_URL` for that immutable snapshot,
`CREDITS_LIVE_DATABASE_URL` for read-only access to the corresponding live
source and `CREDITS_RPC_URL` for a trusted HTTPS RPC on its chain.
The live role needs SELECT on the guard tables, `public.squids`, the active
processor's `status` and `squid_credits.credit_consumption`.
Verify the source, index deployment and RPC belong together and are complete.
The tool trusts their data and cannot detect an omitted chain event or freeze
writers. Reject a lagging replica or an unverified deployment.

Pass `--verify-credit-expiries 137` for Polygon or `--verify-credit-expiries 80002`
for Amoy. Each invocation checks the RPC chain ID, the promoted processor's block
hash and finality, and the block hash again. The block must be strictly past
each expiry. It must be at most 30 minutes old on Polygon to allow for processor
finality, or five minutes old on Amoy. These limits apply again at extraction.

The live query checks the deployment, table owner, processor progress, intent
lines, consumptions and payment guard in one database snapshot. A consumed salt
holds every expired line sharing it. A MANA allocation or a confirmed settlement
in the same wallet and transaction also blocks release. Conflicting lines for a
salt, missing settlement evidence, unknown states or unavailable evidence fail
the run. Reconcile those upstream before repeating the check.

The guard compares an ordered digest of all live intent rows with the source
copy in the same statement that checks the snapshot's liabilities. Only verified
EXPIRED rows can leave the blocking set. No release record is stored or reused.
Keep the snapshot unchanged until the final wallet and ledger comparison.
A successful expiry check covers the reservation decision only. The operator
must still verify the snapshot, payment reconciliation and final balances.

Legacy order-only reversal evidence also blocks cutover until a complete Stripe
dispute listing has been retained upstream. This includes old mixed reversal
amounts, explicit dispute amounts, retained legacy activity and reversal or
restoration timestamps not attributed to the facts reconciler. The listing must
start after the latest legacy activity, and every retained dispute must carry a
verification at least as recent as that listing. Explicit chargeback evidence
requires a real non-inquiry dispute identity. A verified empty listing can resolve
mixed totals as refund-only history; it cannot erase explicit chargeback evidence.
Stop source writes and reconcile both identities and balances before retrying.
The importer never invents dispute identities or labels ambiguous totals as lost.
A restored legacy dispute must retain its real identity with a won outcome, so a
later matching win or re-import clears exactly that restriction.

Disputes must have a known closed outcome and all recorded payment facts must
already be reflected in balances. The node restores a won dispute only when its
own webhook revoked that dispute (`credits.dispute_revocations`); an imported
order carries no such record, since its disputes are closed and netted into
`refunded_cents`/`revoked_credits`, so a later won closure for one restores
nothing. A subsequent reversal of a closed lost dispute, new refund, or new
dispute still needs a supported payment reconciliation owner after cutover;
a successful import alone is not approval to retire the upstream payment service.

`purchases`: keyed by the upstream order id (`order_id`). `credits` is what
the order's purchase credit granted, so the reconciler's paid-vs-granted check
holds by construction. A credited order is `paid` until its net reversal
(`reversal_usd_cents - restored_usd_cents`) covers the charge, then
`refunded`; `revoked_credits` is the net of its refund/dispute_won rows, so a
later Stripe reversal processed by the node claws back only the remainder.
Uncredited orders become `failed` or `abandoned`.

`card_dispute` retains every dispute's PaymentIntent, exact dispute id, outcome,
inquiry flag and update time in `credits.imported_card_disputes`. Non-inquiry
outcomes other than `won` block card admission unless that exact dispute has a
recorded win. Imported wins also populate `credits.dispute_wins` so a delayed
withdrawal for a won dispute cannot reverse its restored credits. No import
creates a local dispute revocation or financial reversal; purchase counters and the
ledger carry effects already applied. Re-import preserves a recorded win.

`purchases.paid_at` comes from the purchase credit's timestamp, not the order's
creation or last update. Local provider request bodies and attempt counts remain
node-owned on re-import.

`wallets.enrolled_at` keeps the earliest upstream program registration date
(`users.created_at`) separately from the node wallet's creation time. A ledger-only
wallet has no enrollment evidence. Local first-enrollment evidence is retained.

`wallet`: `has_started_program = opted_out_at IS NULL`. The ledger step
creates any other wallet with `has_started_program = false`, as the node does.
`dcl_migration.credit_wallet_loaded` records the flag each wallet was given; a
wallet whose flag no longer matches started the program on the node and keeps
it. A wallet with no record only goes from `false` to `true` (the node never
sets `false`), and an unrecorded `true` is never recorded: a start the node
made, even one upstream also shows, stays the node's when upstream later opts
out. The record moves only for wallets the import still owns, so a node start
that upstream later matches is kept the same way. A wallet imported as `true`
before this record existed is unrecorded too and does not follow a later
upstream opt-out.
`is_blocked_for_claiming` is the node operator's block (it refuses spends too)
and is never imported.

`wallet_flag`: each live `multi-account` flag becomes a `credits.wallet_flags`
row (claims blocked, spending allowed, as upstream) with source
`credits-server:multi-account`, IP and linked addresses from `reason`. The
node's flags never expire, so an expiring multi-account flag stays until an
operator unflags it. `captcha` flags are short-lived throttles and are not
imported. Each run drops imported flags that upstream no longer holds and
never re-adds one an operator lifted (`user.unflag`/`user.unblock` audited
after its `flagged_at`); flags raised on the node are left alone. An empty
upstream set while imported flags exist aborts the batch (wrong source database?);
when every upstream flag really has expired or been lifted, rerun with
`--allow-empty credits-server/wallet_flag`.

`purchases` are not overwritten when the node row's `updated_at` is newer
(the node refunded or abandoned it).

## Studios

Studios, their operators and their budgets are carried whole, after the
ledger. Both sides keep a studio's balance as the sum of its budget entries
in USD cents, so it is not a stored value: once the entries are loaded, each
studio's balance is upstream's.

- `studio`: one row per studio, keyed by upstream's `id` (operators and
  entries name it). A studio the node renamed or paused after upstream's last
  change (`updated_at`) keeps the node's values. A name the node already gives
  another studio (compared case-insensitively, as on both sides) stops the
  run; which studio keeps the name is an operator's decision.
- `studio_operator`: each wallet acting for a studio.
  `dcl_migration.credit_studio_operator_loaded` records the operators the
  import added, and only those follow upstream. One upstream removed is
  removed from the node too, so it stops granting from the budget. One the
  node removed after the import is not added back, and one added on the node
  is never touched. An empty upstream set while imported operators exist
  aborts the batch; when upstream really has none, rerun with
  `--allow-empty credits-server/studio_operator`.
- `studio_budget_entry`: every entry, keyed by upstream's `id`, with its
  amount, kind, note, idempotency key and request hash. Entries are
  append-only on both sides, so a replay writes nothing.

| Upstream entry | Node entry |
| --- | --- |
| `deposit` (`usd_cents > 0`) | `deposit` |
| `adjustment` (`usd_cents <> 0`) | `adjustment` |
| `grant` (`usd_cents < 0`), its `credit_id` imported by the ledger step | `grant`, `ledger_id` = the ledger row with `tx_ref` `credits-server:credit:<credit_id>` |
| `grant` whose credit the ledger has not imported (a USD credit not yet available) | `adjustment` of the same amount, its note naming the credit; the run that imports the credit turns it into the `grant` |

The money is never dropped. A grant whose credit is not imported yet still
subtracts from the budget as an adjustment, so the balance stays exact, and it
links to the credit on a later run. The studio grant's credit itself is a USD
`user_credits` row (`studio_grant`), imported by the ledger step as a `grant`
to the player like every other credit.

Each entry keeps upstream's idempotency key and request hash. The node hashes
a request differently from upstream, so a key first used before cutover and
retried after it is refused as reused, never applied twice.

## USD grant audit metadata

After the ledger and studio budget steps, `grant_audit` matches available
positive USD `grant` and `studio_grant` credits with `on_demand_credits`
metadata to the imported paid ledger row by wallet and `tx_ref`. It writes
one `ops.admin_audit` row and links it through `credits.ledger.admin_audit_id`.

| Source | Audit field |
| --- | --- |
| `on_demand_credits.granter_address` | `actor`, the lowercased wallet |
| `user_credits.user_address` and `timestamp` | `target`, the lowercased recipient, and `at`, the grant timestamp in UTC |
| `on_demand_credits.reason`, `annotation` and `credit_id` | `detail.reason`, `detail.annotation` and `detail.upstreamCreditId` |
| `studio_grant` and its imported budget link | `detail.studioName`, null when the name is unavailable |
| Grant audit | `domain = 'credits'`, `action = 'grant'` |

The credits report classifies a grant as `studio_grant` when a studio budget
entry names its ledger row, or when its audit is such an upstream record
(`upstreamCreditId` with `studioName`). An audited Decentraland grant is
`grant`, as is an audit with a `studioName` alone, which the node's admin
route once wrote on grants that spent no budget. IAP, sale proceeds and other
USD sources folded into ledger grants keep their `migrated` report source.

The audit insert and the ledger link commit together. A rerun fills missing
links and preserves existing node or imported audit links. The money and
wallet balances stay the same. Each batch reports the number imported,
skipped because the audit was already linked, and skipped because there was
no matching ledger row. Each unmatched available grant produces a warning
with its upstream credit ID. A dry run reports the same categories for its
rolled-back changes.

## Not migrated

The [credits boundaries ADR](../../../../docs/adr/2026-12-05-credits-boundaries-at-cutover.md)
records which of these are an accepted exclusion, an unsupported integration
or money that still needs reconciliation.

- MANA-denominated `user_credits` (goal, on_demand, legacy iap) and
  `rollbacked_credits` and `on_demand_credits` metadata for MANA: each
  MANA credit is signed by upstream and spendable on the CreditsManager until
  its `expires_at`. Counting it in the node's balance would let it be spent twice.
- USD credits whose `available_at` is in the future (held sale proceeds): the
  node has no hold. A later run imports each once it is available.
- `usd_purchase_intents` as `credits.authorizations`: upstream signed their
  salts; the node's usage index would settle a matching CreditUsed log again.
- `stripe_events`, `stripe_payment_refunds`:
  upstream endpoint's de-duplication and reconciliation state; their outcome
  is in `purchases` and the refund ledger rows.
- `iap_credits` beyond transaction ids, wallets, products, cents, times and refund evidence
  (their Credits are `user_credits` rows), `seasons`,
  `goals`, `season_goals`, `user_progress`, `sale_proceeds`,
  `proceeds_cursor`, `proceeds_abandoned_fills`, `shop_daily_summaries`,
  `usd_purchase_alerts`: no target; money effects are `user_credits` rows.
- Left to the node: `packs`, `idempotency`, `captcha_challenges`, `carts`,
  `cart_items`, `checkouts`, `fulfillment_outbox`, `authorizations`,
  `authorization_lines`, `usage_settlements`, `revocations`, `usages`,
  `usage_index_cursor`, `iap_notifications`, `iap_refund_decisions`.

No watermarks; every run re-scans and is idempotent.

Card admission: imported purchases have `card_request_key` and `card_checkout` NULL.
Re-imports preserve these local reservation fields. Pending imported orders remain
abandoned under the cutover guard; card limits count their settled amounts by `updated_at`.
