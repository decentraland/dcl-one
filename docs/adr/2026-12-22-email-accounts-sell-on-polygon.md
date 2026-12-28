# Email accounts sell their Polygon resales and accept offers from the web Shop

**Accepted on 2026-12-22**

An email account has an in-app wallet, and on Polygon the relay pays its
network fees. Selling was still a web3 wallet's: an email account could buy a
resale but not sell what it held, nor accept an offer on it. Behind `dapps-shop-email-trading`, an email
account can now sell a wearable or emote it holds on Polygon, change the price
of its own listing, take that listing down and accept an offer on what it holds,
from the web Shop's pages.

Its own listing is either one it signed for an off-chain Marketplace or an order
on one of the two older Marketplace contracts on Polygon, the kind the Shop no
longer creates.

## What it can do

| Operation | Screen | What it signs, each relayed with no fee |
|---|---|---|
| Sell | Sell dialog, nothing on sale | the Marketplace's permission over the collection, when it has none; the listing |
| Change the price | Sell dialog, over its listing | the permission, when it has none; the old listing's cancellation; the new listing |
| Remove from sale | Remove dialog | the listing's cancellation |
| Accept an offer | Accept dialog, on the token's offers page | the permission, when it has none; the offer's acceptance |

Only for a wearable or emote on Polygon (`emailTradingToken` in
[`access-rule.ts`](../../library/shop/market/access-rule.ts)), of a collection a
Decentraland factory deployed, and only over a listing of the account, in MANA.
A listing priced in dollars can also be removed,
but its price can't be changed. An offer is one signed on the chain's current
Marketplace, for one use and with no conditions; an offer made on an older
contract, or by a wallet whose signature can't be recovered (a contract wallet),
stays with web3 wallets. A step the relay doesn't take is a failure,
never a fee to pay.

Everything else stays with web3 wallets: Ethereum, LAND, Estates, NAMEs, rentals
and the cart. So do the in-world Shop, the desktop app and `/play`, which don't
show these pages. What an email account does on Ethereum, behind a switch of its
own, is in [its own decision](2026-12-16-email-accounts-pay-on-ethereum.md).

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
`web3`, and tests pin it. For the relay, "absent" is a request with no signed
headers at all: the meta-transaction in its body is still signed.

This is an exception to `AGENTS.md`'s rule to enforce eligibility in the backend
and in settlement. For these operations the switch holds where the account
signs, in the page's in-app signer
([`resaleAuthority.ts`](../../apps/sites/src/features/shop/seller/lib/resaleAuthority.ts)).
It signs a resale step (the permission, the cancellation of a token's listing, a
token's listing, the acceptance of an offer on a token) only when all of these hold:

- the web Shop's own pages hand it the authority;
- the step belongs to the one operation the account's screen reviewed: its
  token, its listing on sale, its new price and date or the offer it takes, and
  whether the screen
  showed what the permission covers;
- a cancellation is, byte for byte, that of the listing reviewed, and an
  acceptance that of the offer reviewed;
- an on-chain order being taken down is still the one its contract holds for the
  token, with the id, the price and the date reviewed;
- the new listing's date, or the offer's, is still ahead, in whole seconds. A
  removal has none;
- the switch is on, as this page last read it;
- the account is under the same sign-in.

The screens also hide the buttons, but the signer is the gate.

## When each thing is read

1. **As the dialog opens**, before its button can be pressed, the screen reads
   the signed listing and matches it to the account's list: the id, the
   Marketplace, the token, the price, who is paid, the date to the second, and
   the signature. The whole signed trade is kept. A new sign-in reads it again.
   For an on-chain order it reads the contract instead, which must hold the
   account's order for the token with the id, price and date of the list.
2. **On the press**, the operation is fixed: that trade, the new price and the
   new date.
3. **Before the permission is asked for, and again after its wait**, the screen
   reads the listing again. The read can only confirm that it is still the same
   signed trade. Another one under the same id, even on the same terms, ends the
   operation, and a new dialog reviews it.
4. **Before each signature is asked for**, after the signer's own waits, the
   conditions above are read again. When one fails, no signature is requested.
5. **When a signature comes back, and right before each hand-over** to the relay
   or to the Shop, they are read once more. When one fails here, the signature
   was already made: it is discarded and never leaves the page.

A step already handed over isn't taken back by any of these. Its outcome is
reported as it is, unknown included.

The call that takes an on-chain order down names the token, not the order: the
contract removes whichever order it holds for that token. So the order counts as
removed only when the transaction's `OrderCancelled` event names it. When the
event names another one, the screen says that another listing of the item was
removed, and the item is read again. A cancellation that lands late can do that
only if the account itself put the token on sale again there in the meantime,
which the Shop and its relay don't offer.

An offer goes through the same five moments: it is read and matched to its row
(the bidder, the token, the MANA and the second it ends) as the dialog opens, and
read again, with the token's owner, before the permission and before the
acceptance. So are the bidder's MANA balance and how much of it the Marketplace
may take: when either is below the offer, or can't be read, no more signatures
are requested.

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

Once the page reads the switch as off, no more signatures are requested for that
operation, and one that comes back late is discarded. The screen says what
happened:

- Nothing sent yet: nothing was listed. A price change says the item is still
  for sale at its current price, when this attempt read that listing on sale and
  its own date is still ahead.
- The permission went through: it stays on, and the same holds.
- The old listing came down: it stays down, nothing new is listed, and the
  screen points to My items for any other listings.
- A step's outcome is unknown: the screen says so and points to My items.
  Nothing is sent again by itself.

An offer that ends, or changes, before it is accepted stays unaccepted, and the
screen says whether the permission given on the way stays.

When the new listing's date passes instead, the form comes back asking for
another date, and says so when the old listing is already down.

Once the switch is on again, the seller lists from the token's page. After a
take-down, another try only lists.

## Consequences

- The Marketplace's permission covers all the account's items in the collection
  until it is revoked. The screen says so before it is asked for.
- An email account revokes it from the Shop's settings, whether this switch and
  the Marketplace are on or off, so turning either off never traps a permission.
  There it can only turn off a permission to sell a Polygon collection, through
  the relay. Its in-app wallet signs an exact revocation on a plain request,
  because it hands nothing over.
- The settings look for those permissions in the collections of the first 1,000
  items the account holds, and of its latest 1,000 sales by listing and 1,000 by
  offer. They say when they couldn't read them all. A collection whose items all
  left the account without a sale isn't found.
- A sale pays MANA to the account's address on Polygon.
- An item on sale comes off sale before an offer for it is accepted. The screen
  offers to remove the listing, and the account's listings are read again before
  each step of the acceptance: found, or unread, nothing more is signed. They are
  the listings the node's index has: one it lacks isn't seen here.
- The relay refuses an acceptance below the node's minimum sale value. The page
  learns it only from that refusal, and says so.
- The switch is off by default, and an unread switch counts as off.
