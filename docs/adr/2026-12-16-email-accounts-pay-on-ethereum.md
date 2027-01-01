# Email accounts pay on Ethereum from their own address

**Accepted on 2026-12-16**

An email account has an in-app wallet with an address of its own. On Polygon the
relay pays its network fee. Nothing relays a purchase on Ethereum, so LAND,
Estates, NAME resales and Ethereum wearables asked every buyer for a browser
wallet. An email account that holds MANA and ETH on Ethereum can now buy them
from its address, behind `dapps-shop-ethereum-by-email`.

## Where it is offered

The page of one token on Ethereum offers it, and only there: its purchase when
it is on sale, an offer on it, and its transfer when the account holds it. So
does the rent page of a LAND or an Estate listed for rent, for its rent (below).
What an owner does with a token there is under its own headings below. The
cart and the in-world Shop don't sell it one.

What such an account can't do there isn't offered to it: a sale it can't pay
shows its price, with no Buy. It has no wallet to connect or to switch to, so nothing it is
shown names one.
The page counts such an account as one that holds MANA
(`sendsOnEthereum` in [`access-rule.ts`](../../library/shop/market/access-rule.ts)),
by the token's own row. It then shows what a holder of Polygon MANA sees there.

The lists lead to those pages. Such an account browses LAND, as everyone does.
An item on Ethereum, which the catalogue's search finds for everyone, shows it
the copies on sale. Resales on Polygon stay for who holds MANA there.

The account sees NAME resales in the lists and buys one on its page, with its
ENS record (below). It transfers a NAME it holds, and one it holds with a
listing, signed or older, it takes off sale as it does a LAND's. Offers on
NAMEs, and listing one for sale, need a web3 wallet.

The account qualifies while the switch is on and this browser holds its
sign-in:
- its thirdweb in-app session;
- or its Magic sign-in (Google, Apple, Discord, X), with
  `dapps-shop-ethereum-by-magic` on too, and only while this browser holds no
  thirdweb session at all. Another account's thirdweb session here doesn't say
  which sign-in is the live one, so it rules Magic out.

When this browser holds the account's thirdweb session, thirdweb signs. The
wallet is picked when the buyer presses to confirm, and the whole purchase or
offer is held to it: each signature asks only that wallet, and if it fails, the
other one is never tried. Right before the wallet is asked, with
nothing awaited in between, the attempt must still be within its time and its
review still open, and the wallet and sign-in must be the same; otherwise the
wallet is asked nothing. A change of wallet or sign-in while it signs drops the
signature. Accounts whose wallet cannot send here never
qualify.

## Why no server rule changes

`AGENTS.md` asks for eligibility in the backend and in settlement. No server of
this repository relays or settles these purchases: the buyer's own transactions
do, against the marketplace contracts. The node still answers that an Ethereum
line needs a web3 wallet. The page changes what its Buy button opens, and the
sender checks the capability again before each transaction. A purchase offered
by mistake cannot be sent. A cart that sends on Ethereum will need the node's
answer to change, and with it a capability declared by the client.

## What is bought is what the page shows

There is no wallet window to read before signing. The dialog therefore checks
the listing against the page: a trade must name the page's token, chain and
listing. An Estate, sold by an order or by a trade, has to hold the parcels the
page shows, read together with its fingerprint and compared one by one. An
order is bound to that fingerprint, and a trade to the one its seller signed. A
wallet's purchase of an Estate checks the same. A price that differs from the page's has to be accepted. A listing
that changes while the dialog is open can't be confirmed, nor can an order made
again at the same price.

## Buying a NAME

A sale moves the NAME and leaves its ENS record with whoever controlled it, who
keeps deciding where the NAME points. The registrar lets only the NAME's owner
take the record over (`reclaim`), so that is a transaction of its own after the
purchase.

- The review lists it as the last step, unless the account controls the record
  already, and its fee counts it. It can't be estimated before the account owns
  the NAME, so the review counts a measured amount as likely and the action's
  cap, 80,000 gas, as the most. A record that can't be read counts as one to
  take over.
- Once the NAME is bought, the step is sent by itself, with the wallet that
  confirmed the purchase and only up to the most confirmed for it. Past that, or
  after a reload, the dialog asks first.
- A purchase whose record wasn't taken over is complete. The dialog says that
  another account still decides where the NAME points, and offers to try again.
- The NAME's page tells its owner while another account has the record, and
  offers to take it over: from an email account's address, or from a wallet. It
  says nothing when the record can't be read.

## Offers

An offer takes no transaction of its own. The seller's acceptance takes the MANA
out of what the bidder authorized, and one authorization serves all the bidder's
open offers. It is set, not added to, so a new one covers the open offers and
the new one together. The account signs the offer only after the chain says that
this much is authorized, for exactly the terms on screen. One offer or purchase
of an account goes out at a time.

- An offer lasts 7 days unless the bidder picks another date, since ending one
  sooner is a transaction with a network fee. The form says both.
- A purchase through the same marketplace uses that authorization. Its review
  says so, and My items offers to authorize the open offers again.
- An Estate's offer is for the parcels its page showed when the dialog opened.
  They are compared with the chain before anything is sent or signed. A wallet's
  offer does the same: the registry takes one only with the Estate's
  fingerprint.
- A cancelled offer is known from the chain at once, and the node's list learns
  it a little later. The page treats it as cancelled meanwhile.
- When the node's answer to a signed offer is lost, the offer may be out. The
  dialog says so and sends only the same signed offer again.

## Giving a token away

The same store and sender can give a token of the account's to another address.
Nobody can undo that, so who it is for is part of what is confirmed. The
token's transfer dialog asks for the address as it does for a wallet, then
reviews the transfer with its network fee and, for a NAME, its two steps. What
follows is on the screens of the account's purchases. The dialog opens on a
transfer this browser sent and hasn't seen end, after a reload too.

- The only call is the token's own `safeTransferFrom`. The plain transfer also
  goes to a contract that can't hold the token, where it is lost.
- What can be given is a list: LAND, Estates, NAMEs and the wearable
  collections with tokens on Ethereum
  ([`sendable.ts`](../../library/shop/market/lib/sendable.ts)).
- A NAME takes two transactions. A transfer alone leaves its ENS record with the
  sender, who would keep deciding where the NAME points, so the registrar hands
  the record over first, and only while the NAME's own transfer would go
  through. The NAME goes only while the record is still the recipient's. If
  the second one fails, the NAME is still the sender's, and a new try skips
  the first while the record is still theirs. The record keeps pointing where
  it did until the recipient changes it.
- Each recipient has a review of its own, which shows the address as it will be
  sent. Addresses where a token is known to be lost are refused, and so are
  Decentraland's contracts on every chain: one that is only on Polygon has no
  code on Ethereum, and nobody could move what is sent there. The review tells
  when any other address is a contract on Polygon alone, and when Polygon
  couldn't be read to tell.
- An Estate goes only with the parcels its page showed. Its registry would give
  away whatever it holds by then.
- Signing can take a while. What a transfer relies on (whose the token is, an
  Estate's parcels, a NAME's record) is read again once the wallet has signed,
  and the signature is dropped unsent when it changed.
- A transfer the network lost can still arrive. One to somebody else waits
  while an earlier one of the same token may still go through. It goes only
  where the network lost the earlier one at the nonce it takes, so only one of
  the two can be mined, and offers at least an eighth more per gas. The wait
  lasts while the browser keeps the earlier one, which is seven days from when
  it was sent. The review names both recipients, and the end says which one got
  it. A new try that stops before it is sent says that the earlier one can still
  go through.

## Gas limits

Every transaction has a fixed limit on the gas it may carry
([`gasLimits.ts`](../../library/shop/market/lib/gasLimits.ts)), whatever the
network estimates or the page asks for. It bounds the gas. The fee the account
confirmed bounds the ETH, and a transaction has to be within both.

- Each limit has two values, one for today's rules (Osaka) and one for
  Amsterdam's, which make new storage several times dearer (EIP-8037). A block
  made under Amsterdam's rules carries the hash of its access list (EIP-7928).
  When a block has none, or can't be read, the lower values hold.
- An Estate's purchase and its rent grow with its parcels. The purchase stops at
  the limit of an accepted offer. Which token is an Estate is told by its
  contract.
- The sender reads the rules and the parcels by itself, and holds every step of
  the purchase to its limit before the first one is signed.
- Before an approval is paid for, the page tries the purchase after it with that
  allowance given to the node. One that would be turned down, or would take more
  than its limit, stops there with nothing paid. When no node can tell, the
  purchase goes on, and the limit holds it once the approval landed.

## Other actions

What else the account sends there is listed in one closed table
([`ethereumActions.ts`](../../library/shop/market/lib/ethereumActions.ts)), an
entry per action: the contract of the book its one call goes to, what it
refuses, the call, and the most gas it may take. The sender compares each
transaction with its entry's call byte for byte, with no ETH and no
authorization of MANA. An action outside the table can't be sent, and none
carries an address or calldata of its own. It has eight:

- taking down a listing the account signed;
- taking down an older listing, an order that the older marketplace keeps;
- withdrawing the rental listings of a LAND or an Estate it owns;
- claiming one back from the Rentals contract once its rental ended;
- allowing the Rentals contract to move its LAND, or its Estates, when they are
  rented;
- allowing a marketplace to move a collection's tokens when they sell;
- accepting a signed offer on a token it holds;
- taking over the ENS record of a NAME it holds, for itself.

### Taking a listing down

Its dialog reads the listing and matches it to the account's list before it can
be confirmed: who signed it, the token, the price and the date. It sends that
one, whatever a later read says. The dialog shows the fee, and the day the
listing ends by itself at no cost.

An older listing is matched to the order its marketplace holds: the seller, the
token, the price and the date. Its call names the token, not the order, and the
marketplace removes whichever order it holds for that token. So the order is read
again before the call is signed, and it counts as removed only when the receipt's
`OrderCancelled` event names it. When the event names another one, the dialog
says that another listing of the token was removed. When the event is missing,
the marketplace is read again.

A removal under way is kept in the purchase records, as every send from the
account's address is. The [removal record](2026-12-23-shop-listing-removal-recovery.md)
that wallets and the relay use doesn't cover it.

### Accepting an offer

Allowing a marketplace and accepting an offer sell, so they also need `dapps-shop-email-trading`. The sender
reads that switch again before each signature. The dialog opens from the
token's offers page.

- The offer is read first and matched to its row: the token, the price, the
  date and the bidder's own signature. The chain then says whether it is still
  open, whether the bidder can pay and whether the account holds the token. An
  offer that can't be accepted, the account's own included, is refused there,
  before any permission is asked for. So is one whose signature the marketplace
  can't read, even when it recovers the bidder off chain: the marketplace takes
  65 bytes that end in 27 or 28, with `s` in the lower half. The offer is read
  once more when the seller presses Allow.
- The permission is a transaction of its own, with its own review and fee. It
  covers every token the account has in that collection until it is taken back,
  and the review says so. It is asked for only when the chain says that it is
  missing and nothing else stands in the way. It goes to the newest marketplace
  only, and it is never given on a NAME.
- The acceptance has a second review, where the seller types the amount. It
  sends that signed offer and no other. Only its own receipt says that the
  token was sold.
- A token leaves the account once: while an accepted offer or a transfer of it
  may still go through, this browser accepts no other offer on it and sends it
  to nobody else, after a reload and from another tab too. The sender reads it
  again under the account's lock, right before it signs. The offer on its way
  can be opened again to see how it ends. Once it failed, the page takes other
  offers again, even when that one is no longer listed.
- An acceptance may take the nonce of another send of the token that the network
  lost. It then offers at least an eighth more per gas, up to a transfer's
  highest tip, and the review says that the earlier one can still go through. A
  transfer offers more than a lost acceptance too.
- An offer with conditions of its own, one signed by a contract wallet and one
  of the older kind still need a web3 wallet, so an email account isn't offered
  to accept them.

### Listing for sale

A listing is signed, not sent, so it costs nothing. It needs
`dapps-shop-email-trading` too, read again before the wallet signs. The dialog
opens from the token's page.

- The permission is the same one, asked for only when it is missing, before the
  review of the listing.
- The in-app wallet signs a listing on Ethereum only through the signer that
  signs its offers there, with a check of its own: one token of a collection
  the account sells from, for MANA paid to the account, for one use, until
  exactly the date confirmed, on the newest marketplace. An Estate carries the
  fingerprint of the parcels its page shows.
- On the press, the token is read again: still the account's, not on sale, and
  the marketplace still allowed. Otherwise nothing is signed. The date and the
  switch hold until the listing is handed to the node.
- When the node's answer to a signed listing is lost, the dialog says that it
  may be on sale and signs no other.
- A new price takes two steps: the listing is taken down, which is a
  transaction, and the token is listed again. An account that stops after the
  first keeps the token with no listing, and the dialog says that nobody can
  buy it in between.

### Managing a rented LAND

The two on a rental are on the LAND's own page. Their dialog reads the
Rentals contract as it opens, and that answer is what is confirmed.

- A withdrawal names the index the open listing was signed at. When the contract
  is past it, the listing isn't open any more and there is nothing to send. The
  call also ends any other rental listing the account signed for that LAND.
- A claim names when the rental ended, by the time of the chain's block.
- A LAND rented since the dialog read it is told so, and nothing is sent.

### Listing for rent

An account lists its LAND or Estate for rent from the LAND's own page, behind
`dapps-shop-email-trading` too.

- The Rentals contract is allowed first, when it isn't: a transaction of its
  own, confirmed apart, over every LAND or every Estate the account has. A LAND
  the contract still holds from an ended rental needs none.
- The listing is signed, not sent. The signer checks every field of it: the
  LAND, one price a day, the periods among the ones the Shop offers, exactly the
  date confirmed, no chosen tenant, and the three indexes read on the press. An
  index ahead of the contract's would let the listing outlive its removal.
- On the press, the chain is read again: still the account's, not rented, and
  the contract still allowed. The date and the switch hold until the listing is
  handed to the node, once. After a lost answer the dialog offers no
  second one; a page opened again reads the listing from the node.
- An open listing is removed before another is signed; its price isn't edited.

## Renting a LAND

The same store and sender rent a LAND or an Estate from its listing, from the
account's own address.

- The dialog has four steps: the period, a review with the operator, the total
  typed to confirm it, and the rent. A signed-out visitor picks the period first
  and signs in to go on.
- The calls are MANA's `approve` to the Rentals contract, when the allowance is
  short, then the Rentals contract's `acceptListing`. That call takes the listing
  as its lessor signed it, the period and the days the page chose, the operator,
  and an Estate's fingerprint. The page rents a period for its longest days, as
  it does for a wallet.
- The operator can deploy scenes to the LAND while it is rented. It is the
  account unless the page names another address, which has to pass the rule a
  transfer's recipient passes (`isOperator`); the sender checks it again. The
  review shows the operator as it is sent, and warns when its address holds a
  contract on that chain, holds one only on the other chain, or couldn't be read
  there.
- An Estate is rented with the parcels its page shows, read again with its
  fingerprint. The gas sent for the rent stops at a [limit](#gas-limits) that
  grows with the Estate's size. One that needs more than that limit is refused
  (`too-large`), and so is, before its approval, one whose limit would pass what
  one transaction may carry (16,777,216 gas, EIP-7825): an Estate of more than
  6,490 parcels, or 3,760 under Amsterdam's rules.
- What the rent relies on is read before it is sent: the listing still open and
  as it was signed, and the LAND not rented already, by the account
  (`already-rented`) or by somebody else (`sold`).
- The page rents only a listing of the LAND or Estate it shows.
- The records keep one rent per LAND or Estate, whatever its listing or period.
  Another rent of it (another listing, period, number of days, operator or
  Estate fingerprint) drops a new fee still waiting for the first.
- After a reload, the rent page opens on a rent that this browser hasn't seen
  end, follows it to its end and shows the LAND rented, until the days its rent
  step was sent for. One the network lost, with no new try to take its place,
  can be dismissed.

## Where its state lives

A purchase holds its balances, fee, nonce and progress in one store per account
and token, not in TanStack Query. They are read at one block and decided on
together. A query would read them again on focus or for another screen, while a
transaction is being sent. What was sent is kept in the browser until it ends,
so a reload, another tab or a closed dialog finds it. A browser that can't keep
it sends nothing.

## Consequences

- The buyer needs ETH for the network fee, and most email accounts have none.
  The dialog sells it by card through Transak, as it sells MANA, where the node
  has Transak's settings. It also shows the address to send it to.
- An ETH order is kept apart from a MANA one, under a key of its own, so neither
  is read as the other. The dialog says that ETH arrived only when the node's
  read of the order says so: a node that doesn't sell ETH ignores the request
  and sells MANA.
- Switching the flag off stops new transactions, also in an open dialog, which
  keeps the last state it showed. A page opened after that shows nothing of a
  purchase already sent, which can still go through on Ethereum.
- The in-app wallet comes from `thirdweb`, pinned to one exact version. No bot
  updates it. A person bumps it by hand and checks it against its
  [pin test](../../apps/sites/src/features/shop/market/ethereum/thirdweb.pin.test.ts).
- A Magic account signs through `magic-sdk`, at the version Sites signs in with:
  - A client of its own is made per chain, as decentraland.org does, through
    Decentraland's RPC for Magic. Magic's frame refuses RPCs it doesn't allow.
  - Before each signature, Magic must still be logged in as the account, on
    that chain.
  - It is asked only to sign (`eth_signTransaction`), and the Shop broadcasts
    what it signed, as with thirdweb. With the Magic account settings it was
    tested with, it opened no window of its own for that. Whether it does
    depends on those settings, not on the Shop's code.
  - The Shop checks the bytes Magic signs, as it checks thirdweb's.
  - Magic's own switch stays off until a purchase and an offer have gone
    through with a Magic account.
