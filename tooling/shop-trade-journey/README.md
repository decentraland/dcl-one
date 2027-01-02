# Shop trade journey

Drives the Shop's trade loop, and its primary loop, end to end on Decentraland's testnet. Two real wallets use the real UI of a
local stack running the `testnet` profile, and every signature and transaction lands on Amoy. The Shop's
unit tests cover the same flows over fixtures; this is the run that shows they work against the chain,
the relayer and the order book.

```sh
pnpm install                                   # playwright-core and viem, in this folder only
set -a; eval "$(foundation-dev env)"; set +a   # exports the running stack's URL and profile
node journey.mts --preflight                   # stack, sign-in and balances; nothing on chain
E2E_ENV_FILE=<file outside the repo> node journey.mts
E2E_ENV_FILE=<file outside the repo> node journey.mts --primary   # discount, MANA and credits purchases
pnpm test && pnpm typecheck
```

## The stack

Run it in its own worktree, started in the testnet profile:

```sh
FOUNDATION_DEV_PROFILE=testnet foundation-dev up
```

The profile mirrors the upstream marketplace API's order book and reads Amoy and Sepolia's subgraphs and
RPCs. Its relay admits Amoy's Decentraland contracts and forwards gasless transactions to the upstream
transactions API, and it builds the Shop to settle on Amoy. The journey does not override the Shop's
chain, so a stack that is not wired for Amoy fails at its first signature. A stack that already holds data of another profile refuses to switch to it, so the two networks
never share a database, and a testnet stack refuses `foundation-dev trades-snapshot`. The journey refuses
to run unless `FOUNDATION_DEV_STACK_PROFILE` (from `foundation-dev env`) is `testnet`.

## Settings

Set these in the environment, or as `KEY=value` lines in the file `E2E_ENV_FILE` names. Keep that file
outside the repository. The journey prints addresses, never keys.

| Variable | |
| --- | --- |
| `E2E_SELLER_KEY`, `E2E_BUYER_KEY` | Private keys of two testnet-only wallets. They must hold nothing on mainnet: `personal_sign` is not chain-bound. |
| `E2E_TOKEN` | `<contract>:<tokenId>`, an Amoy NFT the seller owns. |
| `E2E_PRICE`, `E2E_REPRICE`, `E2E_BID` | MANA amounts. The defaults are 1, 2 and 1. |
| `E2E_SITES_URL` | The stack's Sites URL. The default is `FOUNDATION_DEV_SITES_URL`, and any other value is refused, since `FOUNDATION_DEV_STACK_PROFILE` describes only that stack. `FOUNDATION_DEV_SITES_URL` and `FOUNDATION_DEV_STACK_PROFILE` come from the shell, never from `E2E_ENV_FILE`; `E2E_SITES_URL` may be set in either, and must match. |
| `E2E_ITEM` | `--primary` only: `<collection>:<itemId>`, an Amoy item of a collection the seller created, listed in the Shop for credits and MANA. |
| `E2E_DISCOUNT` | `--primary` only: the discount, a whole percentage from 5 to 70. The default is 10. |
| `E2E_TOPUP` | `--primary` only: the test credits the buyer tops up with the mock card. The default is 100. |
| `E2E_CREDITS_SIGNER` | `--primary` only, optional: the address of the stack's credits signer. The preflight checks it holds `CREDITS_SIGNER_ROLE` on dcl-one's CreditsManager on Amoy. |
| `E2E_RPC_AMOY` | The Amoy RPC for balance and ownership reads. The default is `rpc.decentraland.org/amoy`. |

## The loop

A complete run ends where it started, so it can run again.

1. The seller lists the token, changes its price, and cancels the listing.
2. The buyer bids, cancels the bid, and bids again.
3. The seller accepts the bid, and the buyer now owns the token.
4. The buyer lists it, and the seller buys it back with MANA through the cart.

What each step costs on Amoy:

- Listing and bidding are signatures.
- The upstream transactions API relays approvals and cancels, so the wallet pays no gas. Both cancel steps
  fail if the Shop falls back to a transaction the wallet pays for.
- Accepting a bid is a transaction the seller pays for in POL.
- A purchase pays the price in MANA, plus gas if the relay refuses it.

So both wallets need a little POL, the buyer at least `E2E_BID` MANA and the seller at least `E2E_PRICE`
MANA. The preflight prints both balances and names what is missing.

A run that fails part way leaves things where that step left them. The screenshot and the log name the
step. Before running again:

- After the seller's listing: cancel it in the Shop (`/shop/token/<contract>/<id>/cancel`), or leave it, since
  listing again replaces it.
- After a bid: the buyer cancels it from the token's Bids tab. The preflight stops while the buyer has an
  open bid on the token.
- After the accept: the buyer owns the token. Swap `E2E_SELLER_KEY` and `E2E_BUYER_KEY` for the next run,
  or let the buyer list it and buy it back by hand.

## The primary loop

`--primary` runs on `E2E_ITEM` instead of `E2E_TOKEN`:

1. The seller starts a discount on the item's collection from My Store. That is a signature; the stack
   stores the coupon.
2. The item page shows the regular price crossed out.
3. The buyer buys one unit with MANA through the cart. The step reports the MANA it paid.
4. The buyer tops up `E2E_TOPUP` test credits through the stack's mock card route, signed as the buyer.
   Nothing is charged.
5. The buyer buys one unit with credits through the cart.
6. The seller ends the discount, a transaction the seller pays for in POL.

Creator sales follow decentraland.org's `dapps-shop-creator-sales` rollout flag, and My Store its
`dapps-shop-my-store` flag. Both are off, so the loop turns them on in both browsers the way a host does
(`window.__SHOP_FLAGS__`). The preflight reads the item's
MANA price, checks the buyer can pay it, and refuses a collection that still has a live discount. The MANA
purchase must cost less than the regular price, and the credits purchase must leave the buyer's MANA untouched.

If a step fails after the discount starts, the loop tries to end it unless it already requested the end.
An unanswered relay request or a failure to save a relay hash stops both wallets and skips this cleanup.
Reconcile the payment, then end any remaining discount by hand in My Store.

Each run mints two units, so it runs while the item has supply. The seller needs a little POL, and the
buyer POL and enough MANA for one unit at the discounted price.

### Credits

The stack signs credits with its own key against dcl-one's own CreditsManager on Amoy
(`0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c`, `lib/contracts.mts`), the one the testnet profile names in
`CREDITS_MANAGER_CONTRACT`. The Shop refuses the shared upstream manager (`0x8052…2fb3`). The contract accepts
only a signer that holds `CREDITS_SIGNER_ROLE`. The testnet profile turns on credits when the gitignored stack
state holds that key:

```sh
install -m 600 <key file outside the repo> .cache/dev/credits-signer.key
foundation-dev down && foundation-dev up
```

`grant-credits-signer.mts` gives that key the role. It sends `grantRole` from a wallet that holds the
role's admin role on the contract, and is fixed to Amoy, the CreditsManager and `CREDITS_SIGNER_ROLE`:

```sh
node grant-credits-signer.mts --check   # reads only: the signer it would grant, and whether it already holds the role
node grant-credits-signer.mts           # asks for the admin's key at a hidden prompt, or reads CREDITS_ADMIN_KEY_FILE
```

The signer is the address of `.cache/dev/credits-signer.key` (or of `E2E_CREDITS_SIGNER_KEY_FILE`), or
`E2E_CREDITS_SIGNER`. The script simulates the call first, refuses a wallet without the admin role, waits for
the receipt and reads the role back. It prints addresses, never keys.

A stack holding a granted key signs credits that the mock card hands out for free, and the manager pays them
in its own test MANA. Keep the stack on loopback, as `foundation-dev` runs it, and have the signer's role
revoked when you no longer run the primary loop.

The profile also runs the CreditsManager usage index on Amoy, from the block that deployed the manager, and
the stack signs only once it has caught up. `GET /credits/usage-index/status` reports both, and the primary
preflight reads it. Without the key, the preflight says so and the full loop stops before the discount.

Without a relayer key the relay forwards to the upstream transactions API, which doesn't know this manager, and
admits the published contract list, which doesn't carry it: the relay refuses the manager itself, so a
credits purchase is a transaction the buyer pays gas for (the Shop falls back to the wallet), and an in-app
wallet can't buy with credits. With a testnet-only key of the stack's own, funded with Amoy POL, the relay
admits the bundled list's `amoy` entry, which carries the manager, and the stack signs and pays every relayed
transaction itself, on Amoy only and capped at 200 gwei per gas:

```sh
install -m 600 <key file outside the repo> .cache/dev/relayer.key
foundation-dev down && foundation-dev up
```

Elsewhere the key does little on this profile: the node knows no Decentraland MANA or store contracts on Amoy,
so `/v1/payments/config` names the relayer as `payTo` but answers disabled. The relay pays for at most 100 free
calls a day across every address (approvals, cancels, anything that is no sale or credits spend); sales and
credits purchases are bounded only by the per-address quota, and
addresses cost nothing to make. So the stack refuses to start with a relayer key behind
`FOUNDATION_DEV_PUBLIC_ORIGIN`: keep it on loopback, as for the credits signer, or remove the key.

## Scenarios on a deployed testnet site

`scenario.mts` runs scenarios against a deployed site on the testnets, with two real wallets in two windows, and leaves
evidence a person can review. **It sends nothing unless it is told to:**

```sh
E2E_ENV_FILE=<file outside the repo> node scenario.mts --preflight       # site, sign-ins and balances
E2E_ENV_FILE=<file outside the repo> node scenario.mts all               # web cases eligible for a batch, with a report index
E2E_ENV_FILE=<file outside the repo> node scenario.mts UC-01 UC-05b      # a whole use case, or one variant of it
E2E_ENV_FILE=<file outside the repo> node scenario.mts --spend-gas all   # journeys and eligible web cases that send, for real
E2E_ENV_FILE=<file outside the repo> node scenario.mts --plan --flow sell --tier happy   # what those would send, and its cost
```

### Choosing what to run

Instead of ids, or to pick among some, a command line can say what they are about (`lib/levels.mts`). Each option takes
several values with commas between them, and a use case has to match every option:

| Option | |
| --- | --- |
| `--flow` | `browse`, `buy`, `cart`, `credits`, `sell`, `offers`, `transfer`, `rent`, `names`, `permissions`, `creator` or `notifications`. A use case can be of two, such as buying a NAME with Credits. |
| `--tier` | How much of it: `smoke`, a few that prove that the site works from end to end; `happy`, the main path of each flow for each account; `critical`, the rest of what moves money or permissions and how it goes wrong; `full`, everything. Each has the ones before it. |
| `--network` | `amoy` or `sepolia`. |
| `--account` | Whose purchase, sale or offer it is: `wallet`, `email`, `social` or `signed-out`. |

Filters leave out journeys. Without gas, `all` runs the web cases that can share a batch. With
`--spend-gas`, it starts with the journeys and includes only eligible web cases that send.

`all`, filters and whole groups such as `UC-20` leave out email accounts and in-world cases.
For paid runs and their plans they also leave out the mask batches and isolated local purchases
and relay acceptance. The command lists the IDs it left out and why. Name a case by its full ID
to request it explicitly. An unsupported combination of named cases still fails. A plan uses the
same exclusions and lists cases that send nothing separately.

The batch report lists the permission changes made at the end, with their transaction hashes and fees.
If a submission or its cost remains unknown, the next paid case on that chain waits. Cleanup still runs.

### What it would send

`--plan` sends nothing and opens no page. It reads what the wallets hold and allow and the price of gas, and says for each
use case selected: every transaction, who sends it and who pays for it; every signature besides the sign-in, and what it
lets others do; the MANA that moves; and what stays on chain. It gives each cost at three prices: today's; the limit's;
and at most, which is the limit's with every call taking the most gas that it has and the relay refusing what it can
refuse. Then it adds them up for each payer against what they hold, and says who would run short first and what would cover
it, how many calls the relay takes from each wallet, and where a limit would stop the batch. It also says which of the
selection wouldn't run, and why. All of it goes to `<date>-<time>-plan/plan.json` too. It doesn't cover the journeys: with
`all` or their names, it says which ones it leaves out, and the same for a case in which B is another wallet, unless it is the only one. Nor does it count buying an Estate, and it says so when that one is
selected.

`lib/plan.mts` has what each use case sends, and a test fails when one with something to send isn't there. The gas of each
kind of call comes from receipts of earlier runs, or is an estimate (`measured` in the file says which).

### The limit on the price of gas

`--max-gwei 90`, which is the default, is the most that Amoy's gas can cost, base fee and tip, for a scenario to start. It
is looked at before each one, and A, B and the treasury never offer more for a transaction: one that the price catches
halfway waits for two minutes and then isn't sent, so its scenario fails and says what it left open. The cancellations at the
end have the same limit: one that it stops is left to be cancelled by hand, from that wallet. Sepolia's limit is 10 gwei, or
this one where it is lower. The relay sets its own price, so the limit can't hold for what it already took. `journey.mts`
and `collections.mts` take the option too.

A use case about a wearable or an emote runs on Amoy, and one about a LAND, an Estate or a NAME on Sepolia, where the site
sells them (`lib/places.mts`). Each reads, pays and checks on its own testnet alone, and the report says which one it was.
On Sepolia no relay pays: a wallet pays for each of its transactions in ETH. A owns a LAND, sells it and rents it out, and B
buys it, makes offers on it and rents it. UC-33d, where an email account transfers a NAME, sends nothing. It
needs a free NAME that B holds on Sepolia, and A's page alone sees that A holds it and has ETH for the fee.

### Without sending

The use cases are in `lib/cases-*.mts`, numbered, each with its variants. Each goes through the real site up to the moment
the wallet would send a transaction, or sign something that leaves a listing, an offer or a permission behind. There the
wallet checks that it is asked for what the step expects (`lib/stops.mts`: the chain, the contract, the item, the price and
who gets it), the screen is pictured, and the wallet declines. The report says of each step that it was done, that it
stopped before sending, or that it wasn't reached.

- Signing in, moving around, wrong inputs, rejected requests and reading notifications leave nothing to clean up, so they run whole.
- The balances of A, B, the treasury and the relay are read before the run and after its windows close. A run fails if any of
  them moved, if a wallet signed anything for the site but a sign-in, or if a page tried to send something. What other
  people pay the relay's account, or it pays for them, doesn't count.
- The wallet writes down every signature and transaction it is asked for, the moment it is asked, and each step answers for
  all of them, up to its last picture. One that the step doesn't expect is declined and fails it, and so is one for another
  chain, account or contract, or that comes between two steps. So is the same request again once the wallet declined it, and
  a login that no sign-in is waiting for. One that the person says no to is checked all the same. One that comes once the
  last step is over fails the run.
- What an earlier step would have left on the site is **staged**: a listing or an offer signed by its owner's key, for an
  hour, and shown only in the run's own windows (`lib/staged.mts`). A staged rental carries no signature that a contract takes.
- What an earlier transaction would have left on Sepolia, such as a permission, is staged in what the run's windows read from
  the chain, theirs and their wallets' (`seesOnChain` in `lib/stage.mts`). The checks of the harness read the chain itself.
- A simulated relay can require a real signature, even when a run spends no gas. These cases require the local Shop,
  both Anvil forks and disposable signing wallets. The runner checks them before setup, when it enables the
  simulation and before each simulated relay signature. UC-18n forwards one checked acceptance to the local relay
  and drops its reply.
- A purchase with Credits ends at the same place as one with MANA. The credit it would spend is staged, with no signature
  that a contract takes, since the site puts a real one on hold for minutes. Only UC-02j asks for a real one, once
  (`holdsOnce` in `lib/stage.mts`), and its wallet says no. A wallet with few Credits gets some from the site's mock card
  first, at no charge.
- The use cases that pay by card do it whole, on Stripe's own page, with the cards that Stripe publishes for its test mode
  (`lib/card.mts`). They charge nobody. A window opens the test page of the one order that the site gave it. A request
  for any other page to pay on is cut, also in a frame or a new window. A redirect to one can't be cut: it ends the visit at
  once, and nothing is typed, pressed or pictured there. Stripe's page shows the address of the receipts, so these use cases
  leave no video or trace, and no picture of it. When Stripe asks for a person, the use case is blocked: nothing here gets
  around that. The site mails their receipts, so they need `E2E_INBOX_ADDRESS`.
- A run without gas still leaves some things behind: the new accounts of some cases, the Credits of the mock card, and, for
  the use cases that pay by card, their orders in Stripe's test mode, the Credits that they bought and their receipts.
  UC-02j leaves up to 5 Credits on hold, also when it is stopped halfway. They come back by themselves after some minutes.
- The signatures of staged listings, offers and relayed calls are real, so no trace is kept of a window with one. The report says so in
  every case that stages something.
- For the use cases about an account that can't sign, the wallet locks, moves to another account or is taken out of the
  browser, and an account by email loses what its browser keeps to sign with. No step of theirs expects a signature or a transaction.
- One that waits for something the site or the tests don't have says what, and goes as far as it can. So does one that only
  a payment can show, such as who paid its gas: it is blocked here, and runs with `--spend-gas`.

They leave nothing that another one trips over, so several run at the same time: `--at-once=<n>`, 3 by default and 6 at most. Those that buy a pack
of Credits for the email account go one by one. A batch that checks an email account on Sepolia runs one case at a time.

### Accounts that sign in by email

Name an email case by its full ID. The filter `--account=email` alone cannot start one.
The site holds the key of such an account and signs for it when its page asks, so there is no
wallet window. The run stands where the wallet would: it reads each request on its way to the site, judges it as it judges a
wallet's, and lets it go on only then. For a Sepolia transaction, the run checks the selected enclave account, the exact call,
nonce, value and gas limits before the signing request leaves the browser. Without gas it stops there.
It checks the signed bytes and sender before forwarding the one expected broadcast to the configured Sepolia node.
The run blocks the wallet iframe. Only a direct child navigation to the SDK page with the Shop's public
client ID as its sole parameter can be blocked without failing the case. An account that needs the iframe
to sign fails the check. The Shop's profile faces lookup accepts only a batch of 1 to 100 addresses here.
These checks cover requests from the Shop in the test browser. They assume the site and wallet service are trusted.

The run types the code that is mailed to the account, which it reads from an inbox of the tests' own:

| Variable | |
| --- | --- |
| `E2E_INBOX_ADDRESS` | The inbox's address, with no `+tag`. Sepolia uses `+buyer`. Paid Amoy runs use `+amoy` or `+amoy-card`. Each tag must reach the same inbox. |
| `E2E_INBOX_HOST`, `E2E_INBOX_USER`, `E2E_INBOX_PASSWORD` | Its IMAP server, over TLS, and how to sign in to it. It is opened to be read only. |

The login service mails an address at most 3 codes in 5 minutes, and counts its `+tag` variants as the same address.
The runs on one computer count the codes they ask for in `~/.shop-journey-paid`, and wait for their turn when there are
3. A code that somebody asks for by hand, or from another computer, is not in that count.

The runner reads only mail for the requested address sent after it asked for the code. A separate window
handles the email exchange and one login challenge on the configured site. Except on paid Amoy runs, email cases keep masked Shop
pictures for all participants. Wearable pictures omit the 3D preview because the runner blocks its
frame. Login and private pages, traces and videos are excluded.
Both modes abort unknown background reads and the listed mainnet node reads without forwarding
them. Unexpected dialog and signer errors use fixed codes. Only dry runs include a refused
request's method and public route labels in the JSON record. Unknown labels and identifiers are omitted.

In UC-43h and UC-27c without gas, only the page sees a simulated permission for 1 MANA. The runner
checks the entire offer before refusing the signature.

UC-02h, UC-02j and UC-16i run only without gas. UC-02h stages the Credits and MANA reads and stops at review.
UC-16i stages the balance and allowance and switches accounts during the final balance read. Both
`+buyer` and `+other` must reach the same test inbox and sign in to distinct accounts. The case fails
if the Shop requests an offer signature or the open offers change.

For Sepolia, set `E2E_RPC_MAINNET` and `E2E_RPC_POLYGON` to read-only HTTPS endpoints. At the start
and before each transaction or offer signature both nodes must confirm their chain IDs and zero balances
for ETH on Ethereum, POL on Polygon, MANA on both networks and LAND, Estates and NAMEs on Ethereum.
Other assets are outside this check. Independently, the transaction and offer checks allow only Sepolia.
After the windows close the runner checks the account's nonce, ETH, MANA and LANDs against all known receipts. Reverts cost gas too. Unconfirmed costs are reported as unknown.

UC-25k runs only without gas. A needs at least 1 MANA and B needs a free LAND with no offers.
Only A's page sees 0 ETH, no MANA allowance, B's simulated listing for 1 MANA and B's permission to sell.
The Shop estimates the approval fee. Neither account signs the sale.

#### Paid Amoy cases

Use `--plan` with one exact ID to see the sequence, MANA or Credits limit, number of relay calls,
gas units and cost in POL at 70 gwei. These are forecasts. The relay's gas cannot be capped inside
a call. A paid start above 70 gwei is refused, as is a lower limit set by the caller when exceeded.
Rehearsal records the gas price and still requires a positive reading. It has no price ceiling.
Paid runs need HTTPS endpoints in `E2E_RPC_MAINNET` and `E2E_RPC_POLYGON`. The email account must have
zero ETH, POL, MANA on both networks and no Ethereum LAND, Estates or NAMEs. An unreadable balance stops the run.
Only `--spend-gas` with the same single ID authorizes the attempt. The runner starts no other
case and never funds an account, restores permissions or retries a submission.

Use `node scenario.mts --rehearse UC-01i` with the intended case ID to check the private input,
preflight, login and first signature request without spending the attempt. The guard checks the
request and aborts it. For Credits it holds the first reservation or test pack order. UC-11g
and UC-18c stop after preflight and login because the next step would publish another wallet's
trade. Rehearsal refuses a pending run and creates neither a claim nor a pending marker.

Set `E2E_AMOY_CASE` to a private JSON file outside the repository. Prepare it independently from
the intended account, deployment and chain state before each start. The fields are as follows.

| Fields | Values |
| --- | --- |
| `id`, `origin`, `commit` | Full case ID, exact HTTPS Shop origin and exact commit reported by the site |
| `account`, `other`, `relay`, `collection` | Email wallet, counterparty (use A when unused), payment relay and one approved collection |
| `items`, `token` | One item ID or two distinct IDs in cart order, and the token ID. Use decimal strings and use `"0"` for an unused token |
| `code`, `nonces` | Two objects keyed by `mana`, `market`, `store`, `credits`, `collection`. Supply the lowercase keccak256 of each contract's deployed bytecode and the numeric result of its `getNonce(account)`, respectively |
| `marketIndex`, `signerIndex`, `otherIndex` | Marketplace V3 contract signature index and the two signer indexes as integers. Use zero for an unused other index |
| `nativeWei`, `manaWei`, `freeCents` | Decimal strings for the two balances and an integer for available Credits in cents. The email account's native nonce must be zero |
| `store`, `market`, `operator` | Booleans for unlimited Store and V3 MANA allowances and V3 collection permission. False requires zero or off |
| `storeWei`, `marketWei` | Exact decimal strings from MANA `allowance(account, spender)` for the Store and V3 respectively. Use `"0"` when off. Keep the corresponding flag true after spending from an unlimited grant |
| `orderHash` | For UC-14c and UC-15c, lowercase keccak256 of the current listing signature. Keep the signature out of this file |

Run UC-01i and UC-07h on Store items at 1 MANA each. UC-01i starts with the Store grant off. UC-11g requires A's free token and an existing
collection grant. A signs one V3 listing for 1 MANA. The email account authorizes the Store in
UC-01i and V3 in UC-11g. Only these two may grant unlimited MANA. UC-21f revokes the Store grant.
An approval must leave the maximum allowance. Each MANA purchase must reduce that spender's
allowance by the exact price and leave the other allowance unchanged.

UC-07k starts with zero Credits on `+amoy`. UC-02b and UC-07j can use the remainder. UC-04e
uses `+amoy-card` with zero Credits, zero MANA and no permissions, so run it before UC-13f, which uses that account too. The two card cases each
allow one 50 Credit pack for USD 5 in hosted test checkout. Each Credits purchase permits one
reservation, up to 4 Credits for one item or 8 for two. These four web cases also check the hold notice
on the completed purchase and after a reload when no earlier purchase was pending and the local Git
history confirms the site includes the Credits update. Otherwise the report omits that check from
the plan and records why it was skipped. A page failure is reported separately from settlement.

UC-13f grants the collection permission and leaves a 1 MANA listing. It uses `+amoy-card`, so the next two need a listing
of `+amoy`. UC-14c replaces that
listing at 1.5 MANA. UC-15c removes it. UC-16h and UC-17c each make and cancel a 1 MANA offer
on A's free token. UC-18c needs the collection permission and B's existing V3 allowance and
1 MANA for one offer. UC-20e sends a free token to B. Use different tokens for acceptance and transfer.

For a removal or withdrawal the marketplace must confirm the specific signature's cancellation at
the receipt block and again before completion. A replacement needs that proof before signing.
Transaction, receipt and canonical block must agree. The read checks share a 30-second deadline
after the receipt. If saving a known relay hash fails, the private console prints the hash for
reconciliation. Keep that output private.

The runner claims the case once in `.shop-journey-paid`, even on a blocked start. It locks the
tagged login and holds `amoy-pending` across accounts. On an uncertain result or crash, reconcile
receipts, balances, permissions and open trades manually before removing the pending marker and
leftover account lock. Keep the permanent case claim. A lost publication can leave a trade without
a known ID. Check the account's listings and offers even if the recorded list is empty.

The step report and `run.json` include masked Shop pictures. Private screens such as sign-in,
My items, Settings and hosted checkout are excluded. There are no traces or videos. The isolated
email login permits its usual session challenge. A failed login is tried once more after 20 seconds,
and the report says why it failed. A check of the account or the
chain that refuses ends the run. One that gets no answer counts as a failed login.
When the other person lists or offers, the run waits up to 60 seconds for the Shop to answer with
that trade before it opens the page. All payment and trade signatures must be for Amoy.

The record includes known open trade IDs, receipt times and first observed results in the acting
window and on a fresh signed-out page in epoch milliseconds. Settings has no public view.
The page receives a successful relay answer once its hash is saved. Every later submission waits
for the receipt and chain checks. If the endpoint doesn't answer, the read of the receipt is repeated
for up to 2 minutes. Only the read is repeated, never the call. Waiting for the node to catch up
and repeating state reads share one 30-second limit. They are repeated when that block or the
transaction is missing, or when the endpoint doesn't answer. A mismatch stops the case immediately.
A changed site version prevents the next signature or publication. A missing visitor result after
payment is confirmed is reported separately from an unknown payment. Both stop the batch.

#### Paid Sepolia cases

With `--spend-gas` an email run accepts only a single case by its exact ID. Set `E2E_MAX_ETH` explicitly
to at most 0.0016 for UC-43h or UC-27c, exactly 0.0016 for UC-26d, UC-28d or UC-28e, 0.0024 for UC-26e, 0.0022 for UC-31c or UC-25j, 0.003 for UC-27d or UC-29f, or for UC-30c exactly 0.0016 to rent and at most 0.0026 to claim. Set `E2E_MAX_BATCH_ETH` to at least
the case limit and at most 0.0054. A file named for the case in the user's `.shop-journey-paid`
directory reserves the entire case once, even if it fails or stops before signing. A retry is refused.
Before that, the runner works out the fee that the Shop would quote now. The run stops, and the case stays unclaimed,
if that quote can't be read, is above four fifths of the gas price limit, or would take the permission and the payment
above four fifths of `E2E_MAX_ETH`.
Before claiming a case, the runner locks the email login in the same directory for the paid run.
A second run using that login stops before making a claim. A normal exit releases the lock even
on failure. A crash leaves the `.lock` file in place. Check that the run ended and reconcile the
account's transactions and any open offer before removing its leftover lock. Keep the case claim.
The claim precedes the site check. Each transaction reserves its maximum cost before signing.
UC-26d and UC-26e put the LAND in `E2E_EMAIL_LAND` on public sale at 1 MANA, and UC-26e again at 1.5.
UC-28d and UC-28e list it for rent at 1 MANA a day, for 1 or 7 days. None of these cases
starts within an hour of the moment at which a 30-day expiry passes to the next day. Each listing is
compared whole with the expected one, and cancelled before the next one or the end. Anyone on Sepolia can buy the
LAND, or rent it, while a listing is open. The Rentals contract holds a rented LAND until the rental ends, and then the
account has to claim it back. A run that dies then leaves it open until somebody cancels it or it expires. The final
check says whether a listing was bought, rented or is still open.
Offers require at least 0.00146 ETH of budget, with a ceiling of 4 gwei, 165,000 gas for approval and
200,000 for cancellation. The offer expires at the end of tomorrow. If fees rise after signing,
check My offers and cancel any open 1 MANA offer manually when fees permit.
The case checks the cancellation receipt and the Marketplace's record for that offer.

Only the email account can send, except in UC-25j, UC-27d, UC-29f and the rent of UC-30c. There are no top-ups or permission resets.

In UC-25j the email account buys a LAND from B for 1 MANA, in up to two transactions, in order: its permission for
exactly 1 MANA, if it is missing, and then the purchase. The budget rule below applies to that permission too. B needs a free LAND
and ETH for up to two transactions: letting the marketplace sell its LAND, which stays on, and cancelling the listing
if nobody bought it. If that cancellation fails, the report says so and anyone can buy the LAND for 1 MANA until the
listing expires: take it down by hand in B's My items.

In UC-27d and UC-29f the email account sends up to two transactions, in order: its permission, if it is missing, and then
the sale or the rent. It gives the permission only if the budget left still covers the most gas that payment may ask for, at
the same fee (1,000,000 for the sale and 1,600,000 for the rent); otherwise it signs nothing. B can send its own permission and one cancellation, and signs one offer or one rental listing.
UC-27d stops before sending anything when B allows the marketplace only part of its MANA.

- **UC-27d:** the email account accepts B's offer of 1 MANA for the LAND whose decimal token ID is in `E2E_EMAIL_LAND`.
  B keeps the LAND. Both permissions for the marketplace stay on: B's MANA and the email account's LAND.
- **UC-29f:** the email account rents a free LAND from B for one day, for 1 MANA, and allows exactly that amount. The LAND
  stays in the Rentals contract until B claims it after the rental ends. B's permission for that contract stays on.

UC-30c takes two paid runs at least a day apart, chosen with `E2E_EMAIL_RENTAL_PHASE`. Each has its own claim file, `UC-30c-rent`
and `UC-30c-claim`, and is used once. The LAND is the one in `E2E_EMAIL_RENTED_LAND`.

- **`rent`:** the email account lists the LAND for one day at 1 MANA, and B rents it. B needs 1 MANA, no permission for the
  Rentals contract, and ETH for its approval and its rent, which have their own limit of 0.0071 ETH. The run passes only if the
  contract shows B's rental, for 24 hours from its block, paid once. If B sent no rent, or it was refused or reverted, the account takes the listing down.
  Anyone on Sepolia can rent the LAND first: it then stays rented for that day, and the run fails. While it is rented, B can publish on it.
- **`claim`:** the email account takes the LAND back with one transaction of at most 650,000 gas. `UC-30c-rent.json`, beside the claim
  files, keeps which rental it is. The run stops before using its attempt unless that rental has ended on chain and the Shop
  shows it as rented by B. It can follow a rent that failed after B paid.

If a run fails before the offer or the listing is taken, and its cancellation fails too, the report says so. Take it down by hand.

UC-31c takes a free LAND's
decimal token ID in `E2E_EMAIL_BOUGHT_LAND`. The parcel stays with B. B signs in to check My items and the bell.

### Timing the Shop

Set `E2E_MEASURE=1` for a paid wallet comparison on either testnet or on local forks. The report always
shows the step and case durations. `run.json` records `measuring` and an entry in `measurements` for each
observed operation. Email cases and runs without gas do not open observer tabs.

The watcher starts on the final confirmation press. It reads the acting page and separate read-only tabs
in the same browser contexts every 400 ms. It never presses a notification. Each result includes the
observation count, largest gap, first-look bound, method and whether it first appeared after reloading.
The acting page stops at the end of its step. Observer tabs keep watching through later reads, up to
three minutes on Amoy or nine on Sepolia. They stop before another operation, a send, cleanup or the
end of the case. Each unseen observer gets one reload then. The case never waits out the watch period.
A missing reading stays null and has no effect on the case result. For a change absent on the last
live check, `notSeenByMs` gives that lower bound from the press, even if a reload shows the change.
`visibility` records each observer's initial state. Treat a background tab separately. Only the actors'
videos are kept.

`fromPressMs` and `fromReceiptMs` exclude time in the test wallet's prompt and signature. A negative
value means the change was visible before the page saw the receipt. The block timestamp is independent.
Off-chain offers and listings have no settlement receipt. Local automining is marked separately. Compare
only like networks and block pacing, leaving out unknown pacing and missing readings.

### Sending

With `--spend-gas`, wallets send for real, one scenario at a time: the use cases with something to send, and these
journeys, which go through several of them in a row.

| Journey | |
| --- | --- |
| `resale-mana` | A buys an item from its creator with MANA and puts that token up for sale; B buys it from the token's page. Neither has given the Shop a permission yet, so it asks for one each time. |
| `resale-mana-again` | The same, with the permissions of the scenario before it still on: the Shop may ask for none. Run it right after `resale-mana`. |
| `credits-purchase` | A gets test Credits from the site's mock card and buys an item from its creator with them. Pending while the site has the mock card off (`CREDITS_MOCK_CARD`) or can't settle Credits. |
| `offer-accepted` | B makes an offer on a token of A's; A finds it in My items and accepts it. |
| `offer-cancelled` | B makes an offer on a token of A's and cancels it from My items. The Shop has no way to reject an offer, so this stands in for it. |
| `listing-changed` | A puts a token up for sale, changes its price and takes it down; B can no longer buy it. |
| `cart` | A puts three items of the collection in the cart and pays for them in one transaction, with no permission given yet. |

A use case that sends goes on where it stops without `--spend-gas`:

- What is staged there is done for real first: the listing or the offer it starts from is made in the Shop by its owner. A
  permission it needs on or off is set from the wallet, with no page. A wallet with no free token gets one from the other.
- Its wallet agrees to exactly what each step lists (`asks`, or its `stops` alone), each request once, and to nothing between
  steps. It declines any other, and the step fails. A payment right after a permission may take two: the relay can refuse the
  signature, and then the wallet pays with a transaction of its own.
- After it, each listing, offer and rental listing that it made and that nobody took is cancelled, also when a step failed.
  UC-44e also has B send the Estate back to A, unless something that B sent before may still be on its way.
- The ones that stay without sending are those that end before a signature, an offer that has to expire, an offer on an
  item of someone else's collection, and a wallet with no ETH.
- UC-30a and UC-30b need a parcel whose rental has ended. Run them a day after renting out A's LAND.
- UC-30d follows a single parcel from listing through rental and claim. It stays blocked unless the Sepolia RPC
  is a loopback Anvil node and the operator sets `E2E_ADVANCE_RENTAL_TIME=1` for the run. After the rental checks,
  the runner prints the end timestamp. The operator has five minutes to mine a local block past that timestamp.
  The case reads the block time, aligns the claim page with it and records the sale shown by the page and the API.
  The runner never changes chain time.
- The use cases about a LAND or an Estate take a free one of A's or B's, and say that they wait for one when there is none. Before that
  they give the Shop five minutes to see what the batch last sent, since it may have freed one. All those about a LAND in one batch need
  three between A and B: UC-29a and UC-29b each leave one with the Rentals contract for a day, and UC-31a comes after them.
- UC-33a and UC-43b use A's free NAME or mask. With gas, A signs a public V3 listing at 1 MANA.
  Anyone can buy it before B. B pays the marketplace in MANA and pays gas in ETH. Run UC-43b alone.
  UC-33f uses B's free NAME at 9000 MANA. A signs in and returns without buying.
  Cleanup cancels each listing still open. Without gas these three use unsigned listings in the buyer's window.
- UC-43f needs a different owner's V3 wearable listing within the email account's MANA balance.
  It stops before the MANA approval and requires a run without gas.
- For the masks, use `--plan UC-43c UC-43d UC-43e` or `--plan UC-43d UC-43e` and keep that order for the paid batch.
  It runs one case at a time,
  shares a 0.002 ETH gas ceiling including cleanup and takes no treasury funds. UC-43b and UC-43c
  can each run alone with the same ceiling. Running UC-43d or UC-43e alone with gas requires a local
  Shop with `E2E_LOCAL_SHOP=1` and a verified loopback Anvil node.
  A needs two free masks. B needs 1 MANA, no marketplace allowance and no open Ethereum offer. Both need their own gas.
  Each case restores permissions before the next starts. A failure or an unconfirmed cleanup stops the batch.

For cases that use batch cleanup, the runner records permissions on each chain for the wallets that reach setup
after sign-in. A blocked case adds no wallets. The first snapshot on that chain applies until the batch ends, even
if the case fails. Cleanup waits up to 30 seconds for outstanding transactions before restoring permissions.
It saves each restoration hash with its payer and network in the single run's `run.json`, or in `batch.json`
for a batch or a case that failed before returning a report. Restoration names the configured seller, buyer
or creator even when that account plays different roles across cases. A failed save prevents that send. Check any
permission the runner reports as outstanding before another run.

A batch starts no other scenario once it has spent `E2E_MAX_BATCH_POL` on Amoy, or `E2E_MAX_BATCH_ETH` on Sepolia, when the relay's account is nearly empty, while gas costs over the limit (below), or once
the relay says that a wallet used all its calls of the last 24 hours (`MAX_TRANSACTIONS_PER_DAY` on the site). All the use cases
together take about 29 from A and 10 from B. With the journeys it is over 30 from A, so a site that allows 30 needs two days
for `all`.

Each checks its result on chain and in the Shop, and that A and B get the notifications it should cause, and no other up to
half a minute after its last step: read from the site's API, with how long each took, and shown in the bell's panel. A
missing notification fails its own step and the run carries on.

Two side checks are shown in the report, and their own failure leaves the scenario's result as it is. What a page asks a
wallet for meanwhile still fails the run:

- After a purchase in MANA, the top bar shows the wallet's new balance within 30 seconds, without a reload. The report also
  says when the page read that balance after the purchase's receipt, and what it was told.
- After the last journey, and before one that starts with no permission given, A and B turn off in the Shop's Settings every
  permission they gave.

A journey that needs a token uses one of the collection that A holds and has not put up for sale, or buys one. A journey that
stops halfway can leave a listing or an offer open: the listing comes down from the token's page, and the offer from My
items. A run that is killed can leave those too, and the permissions as they were at that moment.

### The creator's collections

`collections.mts` makes the two collections that a creator's use cases need, through the site's Create pages and with a
wallet of the creator's own. It takes the same settings, and these two:

| Variable | |
| --- | --- |
| `E2E_CREATOR_KEY` | A separate testnet wallet, distinct from the seller, buyer and treasury. It publishes the collections, plays A in creator cases and plays C in the three-wallet cases below. In UC-22d and UC-24c A is the email account. There this key only signs the reads of the creator's own lists, and the collection needs the same two listings as the other creator cases. |
| `E2E_INBOX_ADDRESS` | The tests' email address. The site asks who publishes for a contact, and gets it with the tag `+creator`. The item notification form uses `+notify`. |

```sh
E2E_ENV_FILE=<file outside the repo> node collections.mts               # up to the first signature that costs something
E2E_ENV_FILE=<file outside the repo> node collections.mts --spend-gas   # for real
```

Each run does what comes next for each collection, so it takes two with a curator in between:

1. The first saves both drafts, brings the creator up to the fee from the treasury, accepts the site's publishing terms and
   publishes. The fee is 1 test MANA per item. The site asks for a little more, and the report says how much of that
   permission is left.
2. A curator of the site approves both by hand. Until then a run says that it is blocked. If the site never asks for the
   review, a run fails and says so: its page has no button for that, so a curator has to be told by hand.
3. The second puts on sale the items that need it. One collection stays as it was approved, since a use case starts there. An
   item that is sold out, on sale at another price, or on sale when it shouldn't be fails the run.

The site keeps a collection locked for a day after its publication is sent, also when that one fails on chain. A run that finds
it so gives the publication 15 minutes to arrive, and then publishes again if the page offers to: while one is still on its way,
another one fails, and the relay pays its gas.

A run without `--spend-gas` saves the drafts too. The page offers no payment to a wallet that can't make it, so that run shows
it the fee as its balance, and says so in its report. If an earlier run left a permission that covers the fee, it gets as far as
the publication: the site records the publishing terms, with the contact's address, just before the wallet is asked and
declines. The report says when it did.

A run with `--spend-gas` starts no collection while the relay holds under 0.6 POL, and no further step once a collection took
`E2E_MAX_POL`, which is 0.5 here by default. That limit never comes between the publication and the request for its review,
since they are one step.

### The third wallet

A paid collection run stops before the next collection if any submission or fee remains unknown.

`collections.mts` only uses the relay for the creator's calls. The treasury covers any shortfall in the publishing fee
in test MANA. The creator needs no POL for that command.

In `scenario.mts`, the same wallet can pay gas. Check `--plan` for the treasury transfers, their recipients and gas.

- When the creator plays A, paid cases can use POL on Amoy to clean up. For example, UC-22a restores the collection's
  sale permission and UC-22f removes the two listings. Where setup funds A and B, A's top-up goes to the creator.
  UC-22b keeps My Store open and uses Manage to remove the item in Create. The relay normally pays. The creator
  pays only if the relay refuses or cleanup needs to remove a listing the page never submitted for removal.
  UC-24b ends the discount directly from the creator's wallet. UC-23a and UC-23b take a listing down in the page.
  These four cases stop for reconciliation if a cancellation may have gone through and its result is unknown. UC-23a
  doesn't sign the new listing until the chain confirms that the first one was cancelled.
- In UC-19e, C receives A's token and sends it back during cleanup. C must already hold at least 0.05 POL on Amoy.
  Setup only funds A and B.
- In local UC-25p and UC-25q, C visits a LAND just bought by B. C needs at least 1 test MANA on the Sepolia fork
  and a Marketplace allowance of exactly 1 MANA for UC-25p or zero for UC-25q. The wallet holds any request.

### Local Shop cases

UC-09h needs `E2E_LOCAL_GRANTS_PORT`, the port of a read-only fixture on `127.0.0.1`.
It accepts only `GET /grants/A` and `GET /grants/B`. Each returns HTTP 200 with a single
JSON integer, the current count of posted Credits grants for that account in the local ledger.
Count entries, including repeats, without combining them by order. No other data is returned.
Seed a pack order for A with status `credited`, its grant and balance already posted.
B has a different account and no access to A's order. Keep both accounts idle during the case.
Only A's pending order response is staged. Missing counts or a missing seed block the case.

Set `E2E_LOCAL_SHOP=1` for the isolated Shop with both RPCs pointing to loopback Anvil nodes. Cases marked
`localOnly` appear as blocked elsewhere. Every paid local case and its plan require the configured
HTTPS Shop on `127.0.0.1`, both Anvil forks with the expected chain IDs and disposable wallets.
The runner checks all configured wallets against `E2E_LOCAL_DENY_WALLETS` and verifies the list
with `E2E_LOCAL_DENY_WALLETS_SHA256` before setup. A missing or invalid list blocks the case.
The reader, wallets and treasury use the same RPC on each network, set by `E2E_RPC_AMOY` and
`E2E_RPC_SEPOLIA`. An unset RPC uses that network's public default.
UC-08h, UC-09h and UC-20g need the isolated Shop. The following checks also run without gas on a testnet site.

- UC-35f looks for a rarity with at least 49 Polygon wearables, starting with epic.
- UC-07l needs three distinct Store items, UC-07m two. The first needs at least two copies.
- UC-08f needs stock of at least 16 and 15. UC-08g needs two items at the configured MANA price.
  These carts look for MANA and Credits in one collection and a common Credits payment group.
- UC-14d shows the page unsigned listings and a simulated change of owner. No sale is published.

For UC-08g, UC-16c, UC-43a and UC-44a, the local plan and `--spend-gas` use the full case only with
`E2E_LOCAL_SHOP=1`, the configured HTTPS origin on `127.0.0.1` and both loopback Anvil nodes answering
with the expected chain IDs. Elsewhere these cases stay out of paid selections. Without gas each stops
at the wallet.

- UC-08g uses two Store items of the configured collection at 1 and 2 MANA. Give A enough local Credits
  to review both, with a different account as the beneficiary of both items. Only the initial quote is
  staged. A pays 3 MANA in one transaction. Check both mints, My items and the MANA and Credits balances.
- UC-16c needs an off-sale item with unissued copies, a copy held by A and no offers on it or its copies.
  Set `E2E_ITEM` to that item. B offers to buy any copy.
- UC-43a needs a free mask of A's. UC-44a needs a free Estate of A's with parcels. B offers to buy
  the token. In all three offer cases A checks B's offer, then B cancels it.

### Settings and reports

The scenarios use the settings above for `E2E_SELLER_KEY` (A), `E2E_BUYER_KEY` (B), `E2E_PRICE`, `E2E_TOPUP` and
`E2E_RPC_AMOY` (the runner's own reads and the treasury; A and B send through the default RPC). `E2E_RPC_SEPOLIA` is the same
for Sepolia. They also use these:

| Variable | |
| --- | --- |
| `E2E_REMOTE_ORIGIN` | The only site the wallets may sign in to, as an https origin. The run stops unless the site itself says it runs on Sepolia (`/about`) and settles on Amoy (`/v1/payments/config`), and never takes decentraland.org. |
| `E2E_TREASURY_KEY` | A separate testnet-only wallet with test POL and MANA on Amoy, and test ETH and MANA on Sepolia. At the start of a scenario that sends it tops up A or B with the token it holds under half its target of, or too little of for that scenario. |
| `E2E_TARGET_POL`, `E2E_TARGET_ETH`, `E2E_TARGET_MANA` | Those targets. The defaults are 0.15, 0.05 and 3. |
| `E2E_MAX_POL` | The gas a scenario may use, the relay's included. Past it no further step starts, except the cleaning. The default is 0.2. |
| `E2E_MAX_ETH` | The same for a scenario on Sepolia. The default is 0.01. |
| `E2E_MAX_BATCH_POL` | The gas a batch may use, the relay's included. Past it no further scenario starts. The default is 1.5. |
| `E2E_MAX_BATCH_ETH` | The same for a batch's scenarios on Sepolia. The default is 0.05. |
| `E2E_ITEM` | `<collection>:<itemId>`, an Amoy item on sale from its creator for `E2E_PRICE`, cheap and with plenty of stock. The cart takes three items of that collection at that price. |
| `E2E_RUNS_DIR` | Where runs are written. The default is `state/shop-trade-journey/runs/`. |

Each scenario writes `<date>-<time>-<scenario>/` with `report.html`, `run.json`, screenshots and, for recorded windows, video and a
Playwright trace. The scenario and collection runners save wallet and treasury hashes in `run.json` before
broadcast. The relay determines its own hash. The runner records that hash when it receives it. If the runner
cannot save a relay hash, reconcile the payment before starting another paid run. A saved hash alone does
not confirm that the transaction was mined.

The console runner `journey.mts` saves wallet and relay hashes in `state/shop-trade-journey/<date>-<time>-journey/transactions.json`.
A relay timeout can name a transaction whose submission is still uncertain. Look for its hash under
`unconfirmed` in the console file or in the step notes for a scenario or collection.
An unanswered relay request stops both console wallets. If saving a relay hash fails, the runner prints
the hash and also stops both wallets. Reconcile the payment and end any live discount by hand in My Store
before starting another journey.

The separate administrator command `grant-credits-signer.mts` prints its transaction hash after submission and has
no recovery file.
The external helper that prepares local fixtures also submits transactions outside this recording.

UC-05f starts only if B isn't waiting for its item yet, and clears the request that it makes once the server confirms it.
If the server doesn't confirm it, the request stays and the next run stops at that check. The Shop has no page to clear it. Send
one signed `DELETE` for that item from B's wallet, with `clearItemNotice` in `lib/signed.mts`, while nothing else uses B.
B is the wallet of `E2E_SELLER_KEY` here. Where the site can't send email, a wallet passes this case once for each item, and a
second run fails without a new fault. Asking twice for the same item is not covered.

Email sign-ins and UC-05f run without video or traces. Running more than one also writes `<date>-<time>-all/index.html`, or `-some` when they were
named, with every scenario as a use case. A report has, in this order:

- the use case: what must be so first, what A and B do and what must follow, each line with its result;
- both windows' videos, with each step's place in them;
- every step with each screen the acting window went through, its waits, and its transactions with who paid each. The other
  window is pictured at the step's end, behind a button unless the step checks it too;
- the run's gas by payer.

A click on a picture opens it large. The left and right arrow keys walk through every picture of the run, `B` shows both
windows side by side, and Esc goes back to the report at the picture that was open.

The report masks wallet addresses, and its pictures and videos cover the ones a page writes whole or that are typed in it.
The private keys never reach a page. Do not share the traces: they record the page's requests, which carry the test wallets'
session signatures.

`node history.mts <folder of runs> <folder to make>` makes one page of every batch, to host as that folder: the latest in
full, and the earlier ones folded under it. It keeps smaller copies of the pictures of the last ten batches, in one file
for each run, and the videos of the latest and of the runs that failed. An older batch keeps its results. No trace goes
in. A batch of 20 or more goes by use case, folded, with a button for each result. `--top <batch>` shows another batch in
full, `--note <text>` adds a line at the top, and a `catalogue.html` already in the folder gets a link. It deletes from the
folder it makes what the page doesn't show, so it refuses one that overlaps the folder of runs, or that has runs of its own.
It refuses a link where it writes, or in a run that it shows.

A step pictures the forms as they open and as they are filled, and any other screen its dialog shows on the way. The test
wallet has no window to picture. It holds each request until the page that waits for it is pictured, and the caption says
what it was asked. The time spent on pictures doesn't count in the step's.

It also pictures each press just before it happens, and `run.json` keeps where it lands (`press`). When a page still shows
something that it shouldn't, the step brings it into view and keeps its place too (`wrong`). Neither is drawn on the
picture. A run that measures the Shop's times takes no picture before a press. Neither does
a press that comes right after a check of something that can change at any moment.

Never run two that send at once with the same wallets.

The first sign-in of a wallet offers to create a profile. Only UC-32h creates one if missing, accepting the required terms
for the test account. It saves the profile in the private run folder before buying the NAME. It restores that profile with
a new version after assignment, including after a failed check. The account keeps its purchase and any profile it created.
Select UC-32h alone to check registration and assignment with one purchase. Selecting UC-32a as well buys a second NAME.

## The wallet

It signs in the way a MetaMask user does: the Shop's Sign in opens the login page, and the provider reports
`isMetaMask` on `window.ethereum`, which is the login page's injected-wallet option.

`lib/wallet.mts` is the EIP-1193 provider the page sees, as an extension and as `window.ethereum`. The key
stays in Node: the page forwards each request over a Playwright binding, and signing and sending happen
there with viem. It names its account only to a page that asked to connect. Only the Shop's own top-level page can reach it. It refuses:

- any chain but Amoy and Sepolia;
- typed data whose domain names another chain, in `chainId` or in `salt` (where Decentraland's trade and
  meta-transaction domains carry it), or names no chain at all;
- a transaction for a chain other than the current one, or to a contract outside Amoy's trade contracts
  (MANA, the marketplaces, the bid contract, the collection store) and the token's collection, or on Sepolia outside MANA,
  the marketplaces, the Rentals contract, the NAME sales, the LAND, Estate and NAME registries and,
  without `--spend-gas` only, the one collection of wearables that the use cases trade on Sepolia; in the
  primary loop the seller may send only to the CouponManager, and the buyer only to MANA, the
  marketplaces, the collection store and the CreditsManager;
- a typed-data `chainId` that is not a number, since viem would leave it out of what is signed;
- a transaction that gives away the chain's coin, that may take over 2,000,000 gas, or whose `data` and `input` are two
  different calls;
- requests for another address, and any method that it doesn't know to be a read, such as `eth_sign` or
  `eth_sendRawTransaction`.

It tells its step only of the fields of a message that the signature covers.

`personal_sign` is not chain-bound, which is one more reason to use a wallet that holds nothing on
mainnet.

A failed step leaves a screenshot under `state/shop-trade-journey/`. The run ends with the Polygonscan
link of every transaction it sent.

### Prepare public fork reads

Run the cache command separately for Amoy and Sepolia. It takes no wallet.
Use an empty environment and a private input pipe. Pass the canonical HTTPS
RPC URL on the first line of standard input, then a JSON array of reads.
Keep the URL out of command arguments, history, logs and files. Only a
loopback test server may use plain HTTP.

Use RPCs that serve historical state at both pinned blocks and the block
headers needed by the indexes. From `tooling/shop-trade-journey` with its
pnpm dependencies installed, run the following in Bash. Set `CACHE` to an
absolute directory outside the checkout. Its parent must exist. The example
creates a new private directory by default. Enter one RPC URL per prompt.

```bash
export CACHE="${CACHE:-$(mktemp -d)}"
(
  set +x
  set -e
  node_bin="$(command -v node)"
  for net in amoy sepolia; do
    reads="$(env -i "$node_bin" uc-01h-reads.mts "$net")"
    printf 'Private RPC URL for %s\n' "$net" >&2
    read -rs rpc
    printf '%s\n' "$rpc" "$reads" | env -i "$node_bin" prepare-cache.mts "$net" "$CACHE"
    unset rpc
  done
)
```

For a custom cache, use `[]` for just the chain and block. Each additional read has exactly
`method` and `params`. Use `eth_getCode`, `eth_getBalance` or
`eth_getTransactionCount` with the account and pinned block number in hex.
For `eth_getStorageAt`, put the slot between them. The block numbers and
expected hashes are in `lib/stack-cache.mts`.

The command checks the chain and block before replacing that network's
file with the full requested set. A failed request leaves an earlier file
intact. The offline reader checks the file checksum and pins. It trusts
the chosen provider for state values. The checksum detects accidental
changes and does not authenticate the provider. A missing read stops the
listener. Preparing a header alone cannot provision a Shop case.

Before pushing stack changes, run `node scan-stack.mts "$base"` here with
the full base commit ID. Check names, paths and fixture data manually too.
Keep cache contents, runtime data and reports outside the repository.

### Local Store fixture for UC-01h

The command above generates both complete request lists from `uc-01h-reads.mts`.
They include the full pinned blocks, earlier headers for the index, system
contracts, collection setup and both MANA balance reads. Preparation resolves
`@committee-owner` from slot zero of the Amoy committee at the pin before
reading that account. The lists contain no response values or wallet addresses.
A missing state read reports its method, address and storage slot where applicable.

Set `EXCLUSIONS` to the absolute path of a private exclusions directory. The exclusions
directory holds `exclude` and `exclude.sha256`. Use sorted unique lowercase hex
SHA-256 digests of lowercase account addresses, separated by newlines, and the SHA-256 digest
of that text without a trailing newline. Keep both files outside Git.
Run with no inherited journey settings and with Anvil on PATH.

The launcher runs on macOS, and on GitHub's Linux machines inside
[the wall](#the-wall-on-linux). It needs sandbox-exec (on macOS), PostgreSQL, OpenSSL,
Anvil and Playwright Chromium. Install the Sites and journey dependencies
with pnpm. With the private directories prepared, run these commands from
the root of a clean checkout.

```sh
chmod 700 "$EXCLUSIONS"
node tooling/shop-trade-journey/build-local.mts
node tooling/shop-trade-journey/local.mts UC-01h "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

`build-local.mts` compiles Sites and the Shop example, then saves the commit
and a checksum of both outputs beside the example binary. It sets
`VITE_CREATORS_ENV=dev`, `VITE_SHOP_CHAIN_ID=80002`,
`VITE_SHOP_ETHEREUM_CHAIN_ID=11155111` and, in
`VITE_SHOP_CREDITS_MANAGER`, dcl-one's own Credits contract on Amoy. Inherited `VITE_*` settings are
ignored and untracked `.env*` files in `apps/sites` stop the build. The launcher
refuses local edits, a different commit, a missing build record or changed
outputs before it starts a fork. Rebuild after changing commits.

Each invocation creates fresh accounts, a private database and two pinned forks.
Setup sets balances for the senders and mines local blocks at one-second intervals.
On the Amoy fork it sets the factory collection count in slot 4 to zero. This
empties the list so the index sees only the new collection, without walking
unrelated collections at the pin. The four calls create that collection, add
a committee member, approve the collection and grant the Store minting rights.
Impersonation ends after each call. The launcher checks one unissued item at
1 MANA before starting the Shop. The Ethereum catalogue is empty.

Anvil also listens on loopback TCP. Other programs on the same Mac can
reach that port and change the local forks. This affects only the disposable
forks. Run on a trusted machine.

The server and browser each have one permitted loopback destination. The
gateway and server use a read-only RPC endpoint. The wallet can sign one
login during the sign-in step. The case ends when the visitor is back on
the item. No payment, Credits administration or trace recording is enabled.
After success the launcher stops the children and removes its own temporary
directory. After failure or interruption it stops the children, keeps that
directory for diagnosis and prints its path. Keep the contents private.

### The wall on Linux

`lib/linux-wall.sh` needs bubblewrap. Outside connections are blocked on Linux by a network-less sandbox.
It runs only on GitHub's temporary machines.
`checkWall()` proves it before any key or fork exists. The launcher calls it first on Linux, and then
starts each process without a sandbox of its own. The checkout, both private directories and every program have to be
outside `/tmp` and `/run`, which are hidden. With absolute paths, and a new empty folder in `RUN`:

```sh
sh "$PWD/tooling/shop-trade-journey/lib/linux-wall.sh" "$RUN" "$(command -v node)" "$PWD/tooling/shop-trade-journey/local.mts" UC-01h "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

PostgreSQL's programs have to be on `PATH`. Ubuntu keeps them in `/usr/lib/postgresql/<version>/bin`, which isn't there by default.
An interruption ends everything inside at once, so nothing is cleaned or printed, and the run's files stay in `RUN`.
After a failure, the printed `/tmp/shop-…` is `$RUN/shop-…` outside the wall.

Not covered: processes inside can reach each other and read the run's files and the machine's disk. It isn't recorded
who tried to go outside. vsock, which reaches the machine's own host, and io_uring aren't refused. The check doesn't see
a listening socket that was renamed after binding, or one created after the check outside the hidden folders.
Close both gaps before using the wall on any machine other than GitHub's temporary ones. Chromium
runs without its own sandbox, as on macOS, and the run prints it. The job must hold no secrets. `pnpm test:linux` tests the real wall. No CI job runs it yet.

### Local search (UC-35a)

With the same build and the UC-01h cache, `local.mts UC-35a` runs the search case as a
signed-out visitor. The run has no relay. Any wallet request, even one that
only reads the accounts, and any write stops it. Its catalogue has two items. The run passes only if
the search suggests and lists the one it looks for and leaves the other one out.

### Local notifications (UC-34a)

With the cache of the trade cases, `local.mts UC-34a` runs the case that opens both bells. It has two phases. First it makes
the sale of UC-18a without a browser, with that sale's own guard: B offers and A accepts, with one trade stored and two
publications. Then it opens the browser, where A and B may only sign in, once each. Any other signature and any write,
also marking a notification as read, stop the run.

The sale leaves three notifications: Bid Received and Item Sold for A, and Bid Accepted for B. The run passes only if the
bell, the signed inbox and the local database hold exactly those, each once and for the right person.
It doesn't cover how long a notification takes to arrive, or the other kinds.

### Local relay proof

Before submitting changes to the local stack, run the Shop example tests manually.
The default test selection skips examples.

```sh
(cd services/catalyst && cargo test -p catalyst --example shop_local)
```

The relay proof checks both transactions required by UC-01a. It runs without a browser and does not count as a journey pass.
Use the cache recipe above with `uc-01h-reads.mts "$net" --relay` in place of
`uc-01h-reads.mts "$net"`. Build from a clean checkout and use the same private exclusions as UC-01h.
From the repository root run

```sh
node tooling/shop-trade-journey/local.mts --prove-relay "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

B starts with 1 MANA and no POL on the local fork. B signs the Store's full MANA allowance,
then the purchase of one copy of item 0 for 1 MANA. The local Shop relay pays both fees.
The write listener accepts only the two matching raw transactions in order. A refusal or
uncertain result ends the proof. There is no retry, fallback payment or revocation.
The default UC-01h invocation still has no write listener.

The first fork measurement sets the limits below. The per-gas ceiling is 1.25 gwei
for both calls. The listener checks the maximum fee before submitting each call.

| Call | Gas used | Gas requested | Gas ceiling | Requested maximum (wei per gas) |
| --- | ---: | ---: | ---: | ---: |
| Approval | 89,724 | 107,006 | 130,000 | 1,005,244,312 |
| Purchase | 363,280 | 377,641 | 460,000 | 1,004,588,774 |

These signatures are valid on the real chain 80002. They are harmless here because the
buyer and relay use fresh accounts that are unfunded on the real network, and nothing
leaves this machine. Never reuse or fund them. The relay key travels to the example
only through an anonymous pipe. Wallet keys and signatures stay in memory. Only the
transaction hashes are journaled inside the private run directory before submission.
Keep any retained failure directory private. No capture, trace or report is produced.

### Local browser purchase (UC-01a)

Use the same macOS prerequisites and private directories as the local relay proof.
Prepare the cache with `uc-01h-reads.mts "$net" --purchase`. This includes the relay
reads, the two Amoy venues checked by the sales index and the pending block used
to estimate gas after purchase. From a clean checkout run

```sh
node tooling/shop-trade-journey/build-local.mts
node tooling/shop-trade-journey/local.mts UC-01a "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

A creates the collection during setup. A and B log in through separate browser
contexts. Only B's original item page can request the two signatures during the
purchase step. The browser can reach only the HTTPS gateway. The Shop alone can
reach the private relay listeners. The same transaction limits and replay
precautions as the standalone relay proof apply.

The Amoy fork uses `--slots-in-an-epoch 0` for this case so that Anvil reports each
mined block as finalized. This exercises the real collection, NFT, trade and sale
indexes through the purchase block without measuring a network confirmation delay.
The case checks the balance, copy count before and after reload, and My items.
It checks both signed inboxes before buying, opens both bells afterwards and waits
30 seconds before checking again for unexpected notifications. Only the signed
in-app read is exposed. Email, push, webhook delivery and background jobs are off.
The local check covers one sale-notices pass, completed before the relay reply.
It cannot detect notices from the royalty, bid, transfer or rental jobs because
those producers do not run here.
The positive creator notice for a Store mint remains outside local coverage.
The Shop produces that notice on Polygon mainnet only.

The launcher prints a separate private folder for masked PNG captures. Files are
numbered by capture, step and account. They remain after shutdown. Keep them out
of version control and delete the capture folder after review. The launcher records no browser trace.

### Local email purchase (UC-01i)

Use the browser purchase setup and the same `--purchase` cache.

```sh
node tooling/shop-trade-journey/local.mts UC-01i "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

The result is labelled **local, simulated login**. A fresh sixth account has 1 local
MANA and no POL. This case is separate from the staged 5 MANA check. The browser
uses the email form with a disposable address and code. Its local handler answers
the two login requests and signs one login message in memory. The Sites signing
route must be disabled. No inbox, external signer or browser wallet is used for
the buyer. The run cannot verify an email provider, delivery or remote signing.

The local guard checks each typed request against the email purchase rules and
the two-call relay plan. The case checks the purchase balance, the debit of
1 MANA, the account menu without wallet balances, the copy count, My items and
the notification checks above. The gateway counts local thumbnail pictures and
refused mainnet balance reads. Every such read returns an error. All settlement
reads use the local fork. Unexpected external requests stop the run.

Leave wallet, inbox and signer settings unset. Use the same private capture
precautions as for UC-01a. Neither a real login nor a remote purchase is counted.

### Local checks for signed trades

The browser-free guard checks use `local.mts --prove-11b` for a listing and
`local.mts --prove-18a` for an offer, with the same revision, cache and exclusion
arguments as `--prove-relay`. Neither check counts as a browser journey.

These checks need more pinned state than the purchase cache contains. The
`uc-01h-reads.mts amoy --trades` manifest and the separate
`prepare-cache.mts amoy "$CACHE" --trades` command cover only the code, balance
and nonce of MarketplaceV5 and RoyaltiesManager. The command accepts one
keyless provider on standard input and checks the pin before and after the
reads. The separate `--trade-slots` option on both commands requires those
account reads to be present. It adds seven fixed MarketplaceV5 slots at the
same block for the signature index, pause flag, reentrancy guard, fee collector,
fee rate, royalty resolver and royalty rate. A missing slot stops the offline
run. Both proofs replayed against the same cache with fresh accounts and collections.

For every browser journey of the table below, use `--trade-pages` on both commands after
`--trade-slots`. It adds ten public reads for the MANA display rate and
Multicall3 at the same pin. It verifies the feed address, both contract
runtimes and the unchanged block before saving. An existing row stops the
capture before the first request.

Run a journey, such as the offer or the listing, from the repository root with the prepared cache.

```sh
node tooling/shop-trade-journey/local.mts UC-18a "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
node tooling/shop-trade-journey/local.mts UC-11b "$(git rev-parse HEAD)" "$CACHE" "$EXCLUSIONS"
```

Each run prints the location of its private report and pictures. Delete the
enclosing `shop-trades-*` folder after review.

The same command takes the cases below, and `--prove-13a` and the like run each
one without a browser. Every step has one fixed call, signer and nonce. The relay
sends three times in UC-21a and once in every other case. UC-02a and UC-07e have no `--prove` run: the page signs with the
credit that the server gives it.

| Case | Steps | Trades stored | At the end |
| --- | --- | ---: | --- |
| UC-02a | A buys one copy of an item with Credits | 0 | the copy belongs to A |
| UC-07b | A buys one copy of each of two items in one payment | 0 | both copies belong to A |
| UC-07e | A buys one copy of each of two items with Credits in one payment | 0 | both copies belong to A |
| UC-11b | A lists, B buys | 1 | sold |
| UC-13a | B allows the marketplace on its items, then lists | 1 | open |
| UC-14a | A lists, cancels that listing, then lists at 1.5 MANA | 2 | first cancelled, second open |
| UC-15a | A lists, then cancels the listing | 1 | cancelled |
| UC-16a | A allows the marketplace to spend exactly 1 MANA, then offers it | 1 | open |
| UC-17a | B offers, then cancels the offer | 1 | cancelled |
| UC-18a | B offers, A accepts | 1 | sold |
| UC-20a | A transfers its copy to B | 0 | the copy belongs to B |
| UC-21a | A turns off its three permissions in Settings | 0 | none is on |
| UC-22a | A lets the marketplace sell its collection, then puts a new item on sale | 1 | open |

The Shop gets one single-use ticket for each trade and for each publication, and
refuses any other count. Cancelled, sold and open trades are told apart by the
marketplace's record under the signer and the trade's digest, read at one block.
In UC-13a and UC-16a, B holds the copy and A has the MANA. Setup grants no
permission there, and both accounts keep nonce 0.

UC-07b and UC-20a store no trade and publish the indexes once, after their call. In UC-20a,
A holds the copy, setup grants no permission and both accounts keep nonce 0. The guard accepts exactly one
transfer, from A to B, and no MANA movement. In UC-07b, the collection has two items at 1 MANA each and A starts
with 2 MANA. Setup lets the Store spend it, so A's nonce is 1. The guard accepts the two items only in the
order that the page sends them, and accounts for every MANA between their beneficiary and the fee collector.

UC-21a stores no trade either, and publishes the indexes once, after its last call. Setup gives A its one copy and
three permissions, for the Store and the marketplace to spend its MANA and for the marketplace to move its items,
so A's nonce is 3. The guard accepts only their removal, in the order that the page lists them, and no token or MANA movement.
Settings also asks Sepolia about LAND, Estates and NAMEs. The `uc-01h-reads.mts sepolia --settings` list and
`prepare-cache.mts sepolia "$CACHE" --settings` save the 18 public reads that this needs. If a check fails, or any read after the
first does, the answers stay in `refused-settings.json`, which no run loads. While that file is there, `--settings` stops at
`earlier refused answers` and asks for nothing, because the reads are made only once. Move it out of the cache directory only after
reading it and deciding that the reads may be made again.

In UC-22a, A is the creator. Setup makes one collection with one item, lets nobody sell it, issues no copy and gives
neither person MANA. The guard accepts one call, which lets the marketplace and nobody else sell the collection, and then one
sale: all 100,000 copies at 0.2 USD each, which the page shows as 2 Credits. The page chooses only the sale's salt and its two times. The
start must be within 90 seconds of A's press, and the end within 90 seconds of 182 days after it. My store lists what A made from the
Builder, so the local Shop also runs the node's Builder on the same database, with its writes off. It answers only A's two lists, of
collections and of items, and setup copies both rows there from the Shop's index. The case's last step takes the permission away again.
The local run leaves it out, and its report says so.
Its price is in dollars, so it also needs how old the marketplace lets the MANA price be. `uc-01h-reads.mts amoy --trade-tolerance` and
`prepare-cache.mts amoy "$CACHE" --trade-tolerance` save that one public value, after `--trade-pages`. It is asked once, under the same rules as
`--settings`, and a refused answer stays in `refused-tolerance.json`. Before saving, an offline fork takes the value from memory, and the
deployed code has to read the same one. So this option needs `PATH` to find `anvil`. Every run's setup checks the saved value again.

UC-02a and UC-07e store no trade and publish the indexes once, after the payment. A has no MANA: it tops up 10 Credits with
the mock card, and the Credits contract pays the Store 1 MANA for each item. The page shows 3 Credits for each item, rounded up.
The run makes its own signer key, gives it the signer role on the fork only, and wipes it after the one credit it signs. The guard
takes that credit once, and checks that the payment spent exactly the price from it and none of A's MANA.
The page then reports the payment to the Shop. The run waits up to 30 seconds for that report, and passes only when the Shop answers
that it recorded one.
The Shop then reads the spent Credits itself. If that pass stops early, doesn't publish or finds another number, the run ends with
a `stopped:` line that says which.
Save `--trade-pages` first, as for the other journeys: the credits options don't check for it, but every run of these two cases had it. They also need 15 more public Amoy values, saved with `prepare-cache.mts amoy "$CACHE"` and, in this order, `--credits-code` for the contract's code and
`--credits-slots` for 14 values of its state. `uc-01h-reads.mts amoy` with the same option prints each list. Each option asks once, and a value
that a payment can't work with stops it. Refused answers stay in `refused-credits.json`, under the same rules as `refused-settings.json`.

When one of the guard's own checks refuses something, the run prints `Refused while`, its phase, and the files and lines of the check. It never prints a value.
When the browser, a page or a connection stops the run instead, there can be no such line. The last line, `Local stack stopped at`, says at which step.

The transfer page asks a public Ethereum node whether the recipient is a contract there. The
browser sends that one address to the local Sepolia fork, and the report counts those requests.
A page may only read from that fork and from the local Amoy one. Any other method stops the run.

In UC-11b, UC-14a, UC-15a, UC-17a and UC-18a, setup issues one copy to A and grants the marketplace permission to transfer
that copy and spend B's MANA. Both accounts end setup with nonce 1 and zero
POL. The guard checks those values again after the relay pays. The same
isolation and fresh-account requirements as the Store proof apply.

The Shop must store exactly the trades of the table. After each one, the guard checks its
ID and contents, advances the local clock by mining one empty block and publishes
the indexes. It checks the receipt of every relayed call, and that each trade ends as
the table says.

Only UC-11b and UC-18a sell the token. There the guard also checks the transfers, and
B pays 1 MANA. The treasury is the item beneficiary and receives the royalty.
A receives the remainder and the fee collector receives nothing. The relay
alone pays the acceptance gas. Forced publication measures no index delay.
The private journal includes the native account baseline, trade ID, signature
hash and clock checkpoints.

| Local fork proof | Gas requested | Gas used |
| --- | ---: | ---: |
| UC-18a | 421,834 | 392,618 |
| UC-11b | 421,822 | 392,606 |
| UC-18a repeat | 421,810 | 392,594 |

The single packed call has a ceiling of 450,000 gas at up to 1.25 gwei.
This adds 5% to the largest request and rounds up to the next 10,000 for
variation in calldata and gas estimates. A higher request stops the proof.

The other calls use the same rule. Each limit comes from the largest request among the
runs with and without a browser, and each call has its own limit.

| Call | Cases | Gas used | Largest request | Gas ceiling |
| --- | --- | ---: | ---: | ---: |
| `setApprovalForAll` on the collection | UC-13a | 95,665 | 97,038 | 110,000 |
| `approve` on MANA, for exactly 1 MANA | UC-16a | 89,412 | 106,694 | 120,000 |
| `cancelSignature` on MarketplaceV5 | UC-14a, UC-15a, UC-17a | 106,487 | 106,598 | 120,000 |
| `safeTransferFrom` on the collection | UC-20a | 161,530 | 181,152 | 200,000 |
| `buy` on the Store, for two items | UC-07b | 550,438 | 563,836 | 600,000 |
| `useCredits` on the Credits contract, for one item | UC-02a | 469,583 | 500,752 | 530,000 |
| `useCredits` on the Credits contract, for two items | UC-07e | 658,967 | 693,049 | 730,000 |
| `approve` on MANA, 0 for the Store | UC-21a | 67,440 | 89,250 | 100,000 |
| `approve` on MANA, 0 for the marketplace | UC-21a | 50,340 | 72,150 | 80,000 |
| `setApprovalForAll` on the collection, off | UC-21a | 73,753 | 79,220 | 90,000 |
| `setMinters` on the collection, for the marketplace | UC-22a | 100,113 | 101,608 | 110,000 |
