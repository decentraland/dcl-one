# Email accounts sell their Polygon resales from the web Shop

**Accepted on 2026-12-22**

An email account has an in-app wallet, and on Polygon the relay pays its
network fees. Selling was still a web3 wallet's: an email account could buy a
resale but not sell what it held. Behind `dapps-shop-email-trading`, an email
account can now sell a wearable or emote it holds on Polygon, change the price
of its own listing and take that listing down, from the web Shop's pages.

## What it can do

| Operation | Screen | What it signs, each relayed with no fee |
|---|---|---|
| Sell | Sell dialog, nothing on sale | the Marketplace's permission over the collection, when it has none; the listing |
| Change the price | Sell dialog, over its listing | the permission, when it has none; the old listing's cancellation; the new listing |
| Remove from sale | Remove dialog | the listing's cancellation |

Only for a wearable or emote on Polygon (`emailTradingToken` in
[`access-rule.ts`](../../library/shop/market/access-rule.ts)), of a collection a
Decentraland factory deployed, and only over a listing the account signed on an
off-chain Marketplace, in MANA. A step the relay doesn't take is a failure,
never a fee to pay.

Everything else stays with web3 wallets: an older kind of listing (an
on-chain order), Ethereum, LAND, Estates, NAMEs, rentals, accepting an offer
and the cart. So do the in-world Shop, the desktop app and `/play`, which don't
show these pages.

## Where the switch holds

The node proves an account, never what signs for it. A signed request proves an
address. Its `walletKind` metadata is the client's own word, and the node reads
it only for how a purchase may be paid: a quote's options, and whether a Credits
purchase may pay its rest in MANA (`session_of` in
[`quote.rs`](../../services/catalyst/shop/src/mana/quote.rs)). The relay
authorizes a meta-transaction by its signature alone. The node can't tell an
email account's write from a browser wallet's, so its routes keep one rule for
everyone. Listing creation (`POST /v1/trades`) and the relay
(`POST /v1/transactions`) decide the same with `walletKind` absent, `web2` or
`web3`, and tests pin it.

This is an exception to `AGENTS.md`'s rule to enforce eligibility in the backend
and in settlement. For these three operations the switch holds where the account
signs, in the page's in-app signer
([`resaleAuthority.ts`](../../apps/sites/src/features/shop/seller/lib/resaleAuthority.ts)).
It signs a resale step (the permission, the cancellation of a token's listing, a
token's listing) only when all of these hold:

- the web Shop's own pages hand it the authority;
- the step belongs to the one operation the account's screen reviewed on the
  press: its token, its listing as read before the press, its new price and date,
  and whether the screen showed what the permission covers;
- the switch is on, as this page last read it;
- the account is under the same sign-in.

It reads them again before it signs and before it hands a signature back.
Otherwise it signs nothing. The screens also hide the buttons, but the signer is
the gate.

## What the switch can't do

- It can't take back what was signed. A listing stays valid until it is
  cancelled or expires, and the permission stays until it is revoked.
- It can't stop a submission made elsewhere. Whoever holds a signed listing or
  meta-transaction can send it.
- It isn't a ban on email accounts at the node. A client that signs with the
  account's key can list and relay as any wallet does.
- Off is off as this page saw it. A page keeps the flags it was served until it
  reloads, so switching the flag off upstream doesn't stop a page already open.

## Paths it doesn't cover

Email accounts already sign other relayed writes. They keep their own checks
and don't depend on this switch: a creator's listings of their items and
their import into the Shop, placing and cancelling bids on Polygon, and
transfers. The signer tells a resale apart by what the trade sends: a token. A
bid sends MANA, and a creator's listing sends an item.

## When it goes off during an operation

Each step reads the switch before it is signed and before it is handed to the
relay. Once it is off, nothing more is signed for that operation. The screen
says what happened:

- Nothing sent yet: nothing was listed. A price change says the item is still
  for sale at its current price.
- The permission went through: it stays on, and the same holds.
- The old listing came down: it stays down, nothing new is listed, and the
  screen points to My items for any other listings.
- A step's outcome is unknown: the screen says so and points to My items.
  Nothing is sent again by itself.

Once the switch is on again, the seller lists from the token's page. After a
take-down, another try only lists.

## Consequences

- The Marketplace's permission covers all the account's items in the collection
  and stays on after the sale. The screen says so before it is asked for. An
  email account can't revoke it from the Shop's settings yet. That is the next
  work, before the switch goes on.
- A sale pays MANA to the account's address on Polygon.
- The switch is off by default, and an unread switch counts as off.
