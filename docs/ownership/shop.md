# `shop` ownership

One of the [area contracts](../../AGENTS.md#ownership). A change that affects a paragraph updates it, and the `DATABASE.md` section it names, in the same change.

- Shop depends on neither Social, Comms nor Explore: it reads flag documents through `shared::feature_flags` and serves the Registry's CORS from `shared::cors`; `serve` hands it Social's mailer and profile images (the faces its profile responses warm) and Builder's publication fee, hands Comms its name owners, hands Explore's map grid its LAND listings and parcel data documents and hands Social's first-wear producer its catalogue (`ShopBuyableItems`, over `shop::market::catalog::on_sale_item`) (`src/serve_adapters.rs`). Shop's publication authorization (`shop::credits::publication`) signs a credit and co-signs a `createCollection` call only for what `builder::publication_fee::for_call` answers through that adapter: the collection the call deploys, granted by `builder::access::publisher`, unpublished, and its fee from `builder::rarities`: the items' price in USD, and the MANA the manager pulls at the rarities contract's own oracle, which is what the credit is sized to cover. Shop reads no `builder.*` table and Builder no `credits.*` one.
- Shop owns the inactive Credits program routes and the paid USD ledger. Camera publishes photos and community counts in the [upload transaction](../adr/2026-12-17-camera-upload-publication.md). Comms checkpoints Social badge delivery and resolves outstanding historical Credits receiver bits under the [webhook handoff](../../DATABASE.md) claim. Neither photo nor room events issue Credits.
- `shop::credits::scene_rewards` reads no Worlds, content, LAND or NAME table itself: `serve` attaches `serve_adapters::SceneRewardEvidence`, which reads them through their owners on the grant's own connection: `worlds::core::rewards` (the active scene at a parcel; owner and `deployment`/`streaming` holders), `content::queries::reward_scene_on` (the Genesis City scene at a parcel unless denied), `LandAuthzState::holds_role_on` (LAND and Estate roles now and at a lookback, from the published fold and `land_authz.authz_event`) and the `NameAuthority` (`hold_publication_on`, `name_owner_on`, `owned_names_on`). Unavailable evidence is unknown, never a refusal or a payment.
- `shop::credits::receipts` sends the purchase receipt email through its own outbox, `credits.purchase_receipts`, and the Social mailer that `serve` hands it (`serve_adapters::ShopMailer`). It does not use `shared::notifications`, because those delivery rows need an inbox entry, mail only the account's email and render Social's template. A receipt with no Checkout address reads `social.subscriptions` (`address`, `email`) by SQL and writes nothing there. The greeting's claimed name comes from Shop's own profile reader (`market::profiles::claimed_name`) within a 3 s deadline. Changing a shared column updates this paragraph and `DATABASE.md` in the same change.
- Shop owns rental offer deadlines and `signatures.rental_recheck` (listing ID, chain, revision and queue time). The LAND index invokes Shop's [ownership checks](../adr/2026-12-18-rental-offer-lifecycle.md) after publishing. LAND triggers identify affected assets. Only Shop decides a listing's status.
- Shop absorbs every Marketplace feature (resales, bids, LAND, NAME resale, listing, owners and sales, lists) behind
  the `dapps-shop-marketplace-features` rollout, each for its audience (`library/shop/market/access-rule.ts`):
  `everyone` (rankings, accounts, favorites lists, LAND's page, an item's owners and sales, transferring what one
  owns), `mana` (resales and bids on Polygon, an item page's Listings and Offers tabs included, which signed-out visitors see too: a web3 session, or a
  web2 account holding Polygon MANA it can spend through the relay) and `web3`
  (anything on Ethereum, which needs gas, and selling, accepting a bid, managing LAND), save one page: behind
  `dapps-shop-ethereum-by-email`, the page of a token on Ethereum sells it to an email account that can send the
  transactions from its own address, takes its offers on it, lets it transfer the token when it holds it, and on the
  rent page of a LAND listed for rent rents it to that account
  ([ADR](../adr/2026-12-16-email-accounts-pay-on-ethereum.md)). Such an account also sees the copies on sale of an
  item on Ethereum, takes its own listings down there, older ones included, and on the manage page of a LAND it rents out removes its rental listing and
  claims the LAND back. With `dapps-shop-email-trading` on too, it accepts a signed offer on a token it holds there and lists
  one for sale, each after allowing the marketplace on its collection, and lists its LAND for rent from its manage page, after
  allowing the Rentals contract. It buys a used NAME too, and then takes over the NAME's ENS record, which says who decides where it points; the NAME's page offers any owner that step while another account has the record. An email account makes no offers on NAMEs and doesn't list its own for sale. Behind
  `dapps-shop-email-trading`, an email account sells a Polygon wearable or emote it holds, changes its listing's price,
  takes it down and accepts an offer on it, on the web Shop's pages only; the node can't tell its writes from a wallet's, so that switch holds
  in the page's in-app signer, an exception to the eligibility rule below
  ([ADR](../adr/2026-12-22-email-accounts-sell-on-polygon.md)). `everyone` pages take signed-out visitors too, and
  so do an item's resales and offers on its page, and NAME resales (`resales`, `ethereumResales`): buying one or making an offer asks
  them to sign in first. They also open the rent page of a LAND listed for rent and pick its period there: going on asks
  them to sign in, and the period is kept. An email account that would rent it from its
  own address, but whose signer isn't in this browser, is asked to sign in again on the LAND's page. The Shop's Marketplace tabs and the site's LAND link show only once signed in.
  Apart from those pages, a web2 account signs only relayed writes, with its in-app signer. Web3 means a web3 sign-in
  sites recorded (`apps/sites/src/data/lib/auth/signin-kind.ts`) with a wallet here to sign, never an installed extension
  alone. A recorded account whose signer isn't in this browser (an email account whose in-app signer is gone, a wallet
  account with no wallet here) still sees the actions it would have with it, on what it owns: each one's dialog asks it to
  sign in again or to connect a wallet, and nothing is signed meanwhile (`apps/sites/src/features/shop/market/signerAway.ts`).
  One exception: the in-world HUD outside the web shell (desktop, native) cannot buy or tell the wallet, so a signed-in
  player who is not a guest may browse resales there, and the web Shop decides again. New and migrated Shop code
  follows `docs/web-app-standards.md` and `docs/ui-standards.md`.
- Credits are the main payment option, and a card shows only its Credits price, except for an item on Ethereum,
  which only its owners sell: on the web Shop and in world it shows what the cheapest copy on sale costs, in MANA, to
  whoever that Shop shows resales to. Logged-in web3 wallets can also pay in MANA, offered on the item page and at checkout, and so
  can a web2 (managed) account while it holds MANA on Polygon, where its in-app signer signs the relayed payment with
  no gas (`Session::pays_mana_on` in `services/catalyst/shop/src/policy.rs`'s rule, `offersMana` in
  `library/shop/model/settlement.ts` for what a buyer is shown, the same in the web Shop and the in-world Shop). The
  relay takes no sale under `MIN_SALE_VALUE_IN_WEI`, a dollar price weighed as the MANA it settles for: below it only a
  web3 wallet that pays its own gas is offered MANA alone (`Authoritative::with_relay_minimum`; a client reads it from
  the offer's `mana.nativeGasRequired`), so not in the in-world Shop. Credits and MANA together stay a web3 wallet's.
- LAND and every secondary sale are MANA-only, and priced in MANA: `POST /v1/trades` refuses a resale or bid priced
  in dollars (USD-pegged MANA), which only a creator's item order may be. A web2 account may pay such a line too
  where it settles on Polygon through the relay (a wearable or emote resale's trade, a bundle), as above. Where it
  settles on Ethereum (LAND, NAMEs), or on Polygon outside the relay (a legacy order, a rental, a price under the
  relay's minimum), the page shows that account its price and no Buy, except for a token on sale on Ethereum, on its own
  page behind `dapps-shop-ethereum-by-email`, as above. An email account has no wallet to connect or switch to: no text,
  tooltip, disabled button or error it is shown names one. What it can't do isn't offered to it, or says that it isn't
  available from this account (`apps/sites/test/unit/email-account-copy.ts` reads what every Sites test that mounts the
  Shop's wallet provider shows one). An account whose way of signing in nobody recorded (`ShopWalletState.signInUnknown`)
  may be an email account: the pages, the cart and the purchase dialogs tell it to sign in again, and nothing of the wallet
  that is there. Selling, offers, Settings and the purchase of a resale listed on an older marketplace still take it for
  that wallet's account, and may name it. A resale is bought from its own page: the web cart takes none, and
  one saved before waits there unpriced until removed or bought on its page. No contract sells an item new on Ethereum: its
  page says it is not for sale, no card or outfit adds it to the cart, and one saved before waits there like a resale. The
  in-world Shop sells neither.
- The eligibility rule in root `AGENTS.md` (backend and settlement decide, never a hidden button) has one
  exception: `dapps-shop-email-trading`, above, holds in the page's in-app signer.
