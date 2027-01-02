// Email trades and LAND on Sepolia. There is no injected wallet. A single press can ask for an approval and then a signed offer.
import { erc721Abi, erc20Abi, formatEther, formatUnits, parseAbi, parseEther } from "viem";
import { simulateOfferAllowance } from "./email-gate.mts";
import { sentFromNow } from "./actor.mts";
import { sent } from "./email-offer.mts";
import { claimedBack, dayRented, stillForRent } from "./email-rental.mts";
import { manaPermission, needsGas, startsWith, type Variant } from "./case.mts";
import { cancelLeftOpen, isSet } from "./direct.mts";
import { SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import type { Asked } from "./asked.mts";
import { Waiting, type StepTools, type Stops } from "./evidence.mts";
import { RENTALS, approvesRental, continueRental, emailRentNotice, isRentedOut, paysRental, picksPeriod, rentalResult, rentedAfter, rentedUntil, reviewsRental, canBuyLand, cantBuyLand, canRent, cantRent, fillsRental, forRentAt, holderOf, manages, offersOnLand, ON_LAND, opensLand, ownerActions } from "./land.mts";
import { SEPOLIA } from "./places.mts";
import { allowsMarketplace, holds, onSale, sale } from "./given.mts";
import { buyingTabs } from "./buying-tab.mts";
import { dialogNamesOwner, finishEmailPurchase } from "./purchase-fee.mts";
import { ownerPage, rentalPage, renterPage } from "./watch.mts";
import { shownAsOwner, type Scenario, accepted, checkSale, landReceived, notified, ownedAfter, holdsOffer, INDEXED_MS, listedAt, PAGE_MS, type Context, type Step } from "./scenarios.mts";
import { finishSending, sendTo, shopApi, tokenUrl, appears, finishListing, finishWith, freeToken, idleTokens, removeListing, makeOffer, offersOn, openOffers, ready, tokenRecord, type Token } from "./shop.mts";
import { onlyOf, previewLandSale } from "./staged.mts";
import { seesAllowance, seesApproval, seesGasBalance, seesNameRecord, seesPermissionGas } from "./stage.mts";
import { claimsBack, handsRecord, rents, rentsOut, stopsRenting, transfers, type Period, accepts, cancels, either, letsSell, letsSpendMana, signs, onlyThe } from "./stops.mts";

async function target(c: Context, wearable: boolean): Promise<Token> {
  const contract = wearable ? SEPOLIA_MASKS : SEPOLIA_LAND;
  for (const owner of wearable ? [c.b.address, c.walletA!] : [c.b.address]) {
    const t = await freeToken(c.sites, contract, owner);
    if (t) return t;
  }
  throw new Waiting(wearable ? "a free wearable on Sepolia for the offer" : "B needs a free LAND for the offer");
}

/** After approval, immediately before the signature that makes the offer usable. */
async function ourToken(c: Context, token: Token) {
  const [record, owner] = await Promise.all([tokenRecord(c.sites, token), holderOf(c, token)]);
  if (!record || record.order || record.owner !== owner.toLowerCase() ||
      ![c.walletA, c.b.address].some(w => w?.toLowerCase() === owner.toLowerCase()))
    throw new Error("the token must still be off sale and held by a test wallet");
}

export const allowance = (c: Context) => c.chain.readContract({
  address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [c.a.address, SEPOLIA.marketplace],
});

function cancelOwnOffer(c: Context, token: () => Token, renew: boolean): Step {
  const cancel: Stops = asked => onlyOf(c.a, token(), cancels(token(), true, SEPOLIA))(asked);
  return {
    name: "A cancels its own offer in My items", part: "after", actor: "A", always: true,
    asks: [{ maybe: cancel }],
    async run(s) {
      if (!c.a.wallet.signed.length) return "A signed no offer";
      const { page } = c.a;
      const t = token();
      await openOffers(page, c.sites, "Made");
      const row = page.getByTestId("shop-bid-row").filter({ has: page.locator(`a[href$="/token/${t.contract}/${t.tokenId}"]`) });
      await appears(page, s, ready(row, "Cancel bid"));
      await ready(row, "Cancel bid").click();
      const confirm = ready(page.getByTestId("cancel-offer"), "Cancel the offer");
      await appears(page, s, confirm);
      await s.shot("the fee to cancel this offer");
      const sent = c.a.wallet.sent.length;
      await confirm.click();
      await finishWith(page, s, { what: "cancelling the offer", done: page.getByTestId("offer-cancelled"), failed: page.getByRole("dialog").getByRole("alert").filter({ hasText: /failed|couldn't|not sent/i }) });
      if (c.a.wallet.sent.length !== sent + 1) throw new Error("the page says cancelled without a cancellation from A");
      await s.wait("A's offer to leave the Shop", async () =>
        (await offersOn(c.sites, t))?.every(o => o.bidder.toLowerCase() !== c.a.address.toLowerCase()) ? true : undefined, INDEXED_MS);
      if (renew && await allowance(c) !== parseEther("1")) throw new Error("the remaining allowance is not 1 MANA");
    },
  };
}

export function onePurchase(ids: readonly string[]) {
  if (ids.includes("UC-25j") && ids.includes("UC-27e")) throw new Error("UC-25j and UC-27e each buy one LAND. Pick just one for a paid batch.");
}

export async function freeLands(c: Context, count: number) {
  const free: Token[] = [];
  for (const token of await idleTokens(c.sites, SEPOLIA_LAND, c.b.address)) {
    if (free.some(t => t.tokenId === token.tokenId) || (await offersOn(c.sites, token))?.length !== 0) continue;
    if ((await holderOf(c, token)).toLowerCase() !== c.b.address.toLowerCase()) continue;
    free.push(token);
    if (free.length === count) return free;
  }
  throw new Waiting(count === 2 ? "B needs two free LANDs, one for sale and one for the offer" : "B needs a free LAND to sell");
}

const failedSend = (c: Context) => c.a.page.locator('[data-testid="ethereum-send"]:is([data-state="failed"],[data-state="unconfirmed"],[data-state="fee-moved"]), [role="dialog"] [role="alert"][data-blocked]');

/** Only the buyer's page reads this open offer. No offer or sale is signed. */
async function previewOpenOffer(c: Context, land: Token) {
  if (c.gas || !c.a.wallet.holds || !c.b.wallet.holds) throw new Error("Open offers can only be simulated without gas");
  const { address, page } = c.a;
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const bid = {
    id, tradeId: id, bidder: address.toLowerCase(), seller: c.b.address, tradeContractAddress: SEPOLIA.marketplace,
    network: "ETHEREUM", chainId: SEPOLIA.chain.id, price: String(parseEther("1")), status: "open",
    contractAddress: land.contract, tokenId: land.tokenId, createdAt, updatedAt: createdAt, expiresAt: createdAt + 3_600_000,
  };
  let shown = false;
  await page.route(url => url.origin === c.sites && url.pathname === "/shop-api/v1/bids", async route => {
    const req = route.request();
    const q = new URL(req.url()).searchParams;
    if (req.method() !== "GET" || req.frame() !== page.mainFrame() || q.get("bidder")?.toLowerCase() !== bid.bidder ||
        q.get("status") !== "open" || q.get("network") !== "ETHEREUM" || q.get("sortBy") !== "recently_offered" ||
        Number(q.get("offset")) !== 0 || q.has("tokenId") || q.has("contractAddress")) return route.fallback();
    shown = true;
    return route.fulfill({ json: { ok: true, data: { results: [bid], total: 1 } } });
  });
  return () => shown;
}

export function previewFigures(price: string, fee: string) {
  const clean = fee.replace(/\s+/g, " ");
  if (!/^1(?:\.0+)?(?:\s|$|\$)/.test(price.trim()) || !/about [\d.,]+ ETH/i.test(clean) || !/up to [\d.,]+/i.test(clean))
    throw new Error("The review must show the price of 1 MANA and both network fee figures in ETH");
}

function dryPurchase(c: Context, renew: boolean): Step[] {
  let sawOffer: (() => boolean) | undefined;
  return [{
    name: "A's page sees a simulated listing of B's free LAND for 1 MANA" + (renew ? " and a simulated open offer on another LAND" : ""),
    actor: "A", part: "given", async run() {
      if (c.gas || !c.a.wallet.holds || !c.b.wallet.holds || c.chain.chain.id !== SEPOLIA.chain.id)
        throw new Error("The preview needs both wallets held on Sepolia");
      const [land, other] = await freeLands(c, renew ? 2 : 1);
      const allows = await allowance(c);
      await seesAllowance(c.a, SEPOLIA.marketplace, 0n, SEPOLIA);
      if (allows) await seesPermissionGas(c.a, SEPOLIA.marketplace, parseEther("1"), SEPOLIA);
      await seesApproval(c.a, SEPOLIA, { contract: SEPOLIA_LAND, owner: c.b.address, operator: SEPOLIA.marketplace });
      if (renew) sawOffer = await previewOpenOffer(c, other!);
      await previewLandSale(c, land!);
      await opensLand(c, c.a, land!);
      return "Only this page sees B's sale and permission to sell and A's allowance at zero. No sale or offer is signed." +
        (allows ? ` A really allows ${formatEther(allows)} MANA, so the gas of a first permission is ours too.` : "");
    },
  }, {
    name: "A opens Buy with MANA, presses Continue and checks the price and the network fee" + (renew ? " and the warning about open offers" : ""),
    actor: "A", part: "when", async run(s) {
      const { page } = c.a;
      await page.getByTestId("land-buy").click({ timeout: PAGE_MS });
      const next = ready(page.getByTestId("ethereum-checks"), "Continue");
      await appears(page, s, next);
      await next.click();
      const review = page.getByTestId("ethereum-review");
      await appears(page, s, ready(review, "Authorize and buy"));
      const value = (label: string) => review.locator("dt").filter({ hasText: new RegExp("^" + label + "$") })
        .locator("xpath=following-sibling::dd[1]").innerText({ timeout: 5000 });
      const price = await value("Price"), fee = await value("Network fee");
      previewFigures(price, fee);
      if (renew) {
        await review.getByText(/uses the MANA you authorized for your open offers/i).waitFor({ timeout: PAGE_MS });
        if (!sawOffer?.()) throw new Error("The review never read A's simulated open offer");
      }
      await s.shot("the price and network fee");
      s.note("1 MANA. Network fee " + fee.replace(/\s+/g, " "));
    },
  }, {
    name: "A presses Authorize and buy. The first request is held before signing", actor: "A", part: "then",
    stops: letsSpendMana(SEPOLIA.marketplace, "1", "1", SEPOLIA),
    async run(s) {
      if (c.gas || !c.a.wallet.holds) throw new Error("The preview must stop before signing");
      await ready(c.a.page.getByTestId("ethereum-review"), "Authorize and buy").click({ timeout: PAGE_MS });
      await s.wait("the held MANA permission", async () => undefined, PAGE_MS);
    },
  }];
}

type WearableRow = {
  nft: { owner: string; contractAddress: string; tokenId: string };
  order?: { contractAddress: string; tokenId: string; owner: string; status: string; tradeId?: string; marketplaceAddress: string; price: string; chainId: number } | null;
};

export async function wearableForSale(sites: string, buyer: string, balance: bigint) {
  let short = false;
  const pages = new Set<string>();
  for (let skip = 0; ; skip += 50) {
    const rows = (await shopApi<{ data?: WearableRow[] }>(sites,
      `nfts?category=wearable&network=ETHEREUM&isOnSale=true&first=50&skip=${skip}`))?.data;
    if (!Array.isArray(rows)) throw new Error("The Shop did not return the wearables on sale");
    for (const { nft, order } of rows) {
      if (!order?.tradeId || order.status !== "open" || order.chainId !== SEPOLIA.chain.id ||
          order.contractAddress.toLowerCase() !== nft.contractAddress.toLowerCase() || order.tokenId !== nft.tokenId ||
          order.owner.toLowerCase() !== nft.owner.toLowerCase() || order.marketplaceAddress.toLowerCase() !== SEPOLIA.marketplace.toLowerCase() ||
          nft.owner.toLowerCase() === buyer.toLowerCase() || BigInt(order.price) <= 0n) continue;
      if (BigInt(order.price) > balance) { short = true; continue; }
      return { token: { contract: nft.contractAddress, tokenId: nft.tokenId }, price: formatEther(BigInt(order.price)), owner: nft.owner };
    }
    if (rows.length < 50) break;
    const first = rows[0]!.nft;
    const key = first.contractAddress + "/" + first.tokenId;
    if (pages.has(key)) throw new Error("The Shop repeated a page of wearables");
    pages.add(key);
  }
  throw new Waiting(short ? "A needs enough MANA for a wearable on sale" :
    "No wearable is on sale on Ethereum's test network with the current marketplace");
}

async function mentionsWallet(c: Context, s: StepTools) {
  if (await c.a.page.getByText(/\b(wallets?|web3|metamask)\b/i).filter({ visible: true }).count())
    s.note("The Shop mentioned a wallet to an email account.");
}

/** No email account holds a NAME on Sepolia, so only its own page sees it hold one of B's. */
export const emailName: Variant = {
  v: "d", title: "an email account transfers it", roles: { a: "transfers the NAME by email", b: "holds the NAME for real, and is the address it goes to" }, email: true,
  staged: "Only A's page sees that A holds B's NAME and its record, what the two transactions would take, and that A has 1 ETH for them.",
  note: "It stops before the first of the two transactions. Sending them needs a NAME of the account's own and its own audited guard.",
  steps(c) {
    let name!: Token;
    const { page } = c.a;
    const held = holds(c, c.a, t => { name = t; }, { contract: SEPOLIA_NAMES, called: "a NAME" });
    return [
      {
        ...held,
        async run(s) {
          if (c.gas || !c.a.mail || !c.a.wallet.holds || c.chain.chain.id !== SEPOLIA.chain.id) throw new Error("Requires the email account on Sepolia without gas");
          const said = await held.run(s);
          await seesNameRecord(c.a, SEPOLIA, name, c.b.address, c.chain);
          await seesGasBalance(c.a, SEPOLIA, parseEther("1"));
          return said;
        },
      },
      {
        name: "A opens its NAME, presses Transfer and enters B's address", part: "when", actor: "A",
        async run(s) {
          await page.goto(tokenUrl(c.sites, name));
          const transfer = page.getByTestId("owner-transfer");
          await appears(page, s, transfer);
          await mentionsWallet(c, s);
          await s.shot("the NAME's page, as its owner sees it");
          await transfer.click();
          const form = page.getByTestId("shop-transfer");
          await form.getByLabel("Recipient address").fill(c.b.address);
          await s.shot("the address, before Continue");
          await ready(form, /^Continue$/).click();
        },
      },
      {
        name: "A sees the fee in ETH and that a NAME takes two transactions", part: "then", actor: "A",
        async run(s) {
          const review = page.getByTestId("shop-transfer-confirm");
          await appears(page, s, ready(review, /^Transfer$/));
          await mentionsWallet(c, s);
          nameReview(await review.getByTestId("shop-transfer-fee").innerText({ timeout: 5000 }), await review.getByTestId("shop-transfer-steps").innerText({ timeout: 5000 }));
          if ((await review.getByTestId("shop-transfer-address").innerText()).trim().toLowerCase() !== c.b.address.toLowerCase()) throw new Error("The review shows another address");
        },
      },
      {
        name: "A presses Transfer. Handing over the NAME's record is held before signing", part: "then", actor: "A",
        stops: asked => handsRecord(name, c.b.address)(asked),
        async run(s) {
          if (c.gas || !c.a.wallet.holds) throw new Error("A held transfer review is required");
          await ready(page.getByTestId("shop-transfer-confirm"), /^Transfer$/).click({ timeout: PAGE_MS });
          try { await s.wait("the held handover of the record", async () => undefined, PAGE_MS); }
          finally { await mentionsWallet(c, s); }
        },
      },
    ];
  },
};
export function nameReview(fee: string, steps: string) {
  const clean = (said: string) => said.replace(/\s+/g, " ");
  if (!/network fee for both/i.test(clean(fee)) || !/about [\d.,<]+ ETH/i.test(clean(fee)) || !/up to [\d.,<]+ ETH/i.test(clean(fee))) throw new Error("The review must show one fee for both transactions, in ETH");
  if (!/two transactions/i.test(clean(steps))) throw new Error("The review must say that a NAME takes two transactions");
}

export const emailWearable: Variant = {
  v: "f", title: "an email account buys one", roles: { a: "buys the wearable with an email account" }, email: true,
  note: "The purchase stops before the first MANA permission. Paying from an email account needs its own audited guard.",
  steps(c) {
    let price: string;
    const { page } = c.a;
    const check = (s: StepTools) => mentionsWallet(c, s);
    return [{
      name: "A opens another owner's wearable on sale on Ethereum with the current marketplace", actor: "A", part: "given",
      async run(s) {
        if (c.gas || c.worldLocal || !c.a.mail || !c.a.wallet.holds || !c.expected || c.chain.chain.id !== SEPOLIA.chain.id)
          throw new Error("Requires the email account on Sepolia without gas");
        const sale = await wearableForSale(c.sites, c.a.address, c.expected.mana);
        if ((await holderOf(c, sale.token)).toLowerCase() !== sale.owner.toLowerCase()) throw new Waiting("The wearable changed hands");
        if (await allowance(c) !== 0n) throw new Waiting("The email account must start without a MANA permission");
        price = sale.price;
        await page.goto(tokenUrl(c.sites, sale.token));
        try { await appears(page, s, page.getByTestId("cta-buy-ethereum")); }
        finally { await check(s); }
        return `The listing is for ${price} MANA`;
      },
    }, {
      name: "A presses Buy with MANA and Continue, then checks the price and the network fee", actor: "A", part: "when",
      async run(s) {
        await page.getByTestId("cta-buy-ethereum").click({ timeout: PAGE_MS });
        const next = ready(page.getByTestId("ethereum-checks"), "Continue");
        await appears(page, s, next);
        await check(s);
        await s.shot("The checks before buying the wearable");
        await next.click();
        const review = page.getByTestId("ethereum-review");
        await appears(page, s, ready(review, "Authorize and buy"));
        await check(s);
        const value = (label: string) => review.locator("dt").filter({ hasText: new RegExp("^" + label + "$") })
          .locator("xpath=following-sibling::dd[1]").innerText({ timeout: 5000 });
        const shown = (await value("Price")).trim().split(/[\s$]/)[0]!.replaceAll(",", "");
        if (parseEther(shown) !== parseEther(price)) throw new Error("The price differs from the listing");
        const fee = (await value("Network fee")).replace(/\s+/g, " ");
        if (!/about [\d.,]+ ETH/i.test(fee) || !/up to [\d.,]+/i.test(fee)) throw new Error("The review is missing a fee figure");
        await s.shot("The price and network fee");
      },
    }, {
      name: "A presses Authorize and buy. The exact MANA permission is held before signing", actor: "A", part: "then",
      stops: asked => letsSpendMana(SEPOLIA.marketplace, price, price, SEPOLIA)(asked),
      async run(s) {
        if (c.gas || !c.a.wallet.holds || !price) throw new Error("A held purchase review is required");
        await ready(page.getByTestId("ethereum-review"), "Authorize and buy").click({ timeout: PAGE_MS });
        try { await s.wait("the held MANA permission", async () => undefined, PAGE_MS); }
        finally { await check(s); }
      },
    }];
  },
};

/**
 * Waits until the block before the newest one was made at or after the start time that B signed, so that a node one block
 * behind takes the listing or the offer too. A read that fails is tried again. Returns how many seconds after that time the newest block was made.
 */
export async function listingStarted(c: Context, s: Pick<StepTools, "wait">): Promise<number> {
  const signed = c.b.wallet.signed.filter((x) => x.contract.toLowerCase() === SEPOLIA.marketplace.toLowerCase());
  const starts = Number((signed[0]?.message.checks as { effective?: unknown } | undefined)?.effective);
  if (signed.length !== 1 || !Number.isSafeInteger(starts) || starts <= 0) throw new Error("B has to have signed one listing or offer with a start time");
  return s.wait("two blocks since its start time", async () => {
    const newest = await c.chain.getBlock().catch(() => undefined);
    if (!newest || Number(newest.timestamp) <= starts) return undefined;
    const before = await c.chain.getBlock({ blockNumber: newest.number - 1n }).catch(() => undefined);
    return before && Number(before.timestamp) >= starts ? Number(newest.timestamp) - starts : undefined;
  }, INDEXED_MS);
}

/** The dialog is read right after the purchase, before the next step closes it and opens the page. */
const withDialog = (dialog: Step, [bought, page, ...rest]: Step[]): Step[] => [bought!, dialog,
  { ...page!, name: "The LAND's page says it is A's and offers no Buy: right after closing the dialog, and then after a reload" }, ...rest];

/** One sale uses exactly its price in permission. `renew`: an open offer already covers it. If not, the purchase may give it first. */
export function emailPurchase(renew: boolean): Variant {
  return {
    v: renew ? "e" : "j", title: renew ? "an email account whose permission is off" : "an email account",
    roles: { a: "buys the LAND with an email account", b: "sells the LAND" }, sends: "both", email: true,
    staged: "Only A's page sees B's listing, permission to sell and zero MANA allowance." + (renew ? " It also sees a simulated open offer for 1 MANA." : ""),
    steps(c) {
      if (!c.gas) return dryPurchase(c, renew);
      let land!: Token;
      let offered!: Token;
      const price = parseEther("1");
      const allow = letsSpendMana(SEPOLIA.marketplace, "1", "1", SEPOLIA);
      const accept: Stops = asked => onlyOf(c.b, land, accepts("listing", [{ asset: land, price: "1" }], true, SEPOLIA))(asked);
      // With an open offer, its permission is there by the time of the purchase.
      let covered = renew;
      const button = () => covered ? "Buy" : "Authorize and buy";
      const offer = renew ? emailOffer(false, () => offered).steps(c) : [];
      const cleanup = renew && c.gas ? [offer.pop()!] : [];
      return [
        {
          name: renew ? "B has two separate LANDs for the purchase and the offer" : "B has a free LAND for the purchase",
          actor: "Chain", part: "given",
          async run() {
            if (c.price !== "1") throw new Error("the email purchase is for 1 MANA");
            const free = await freeLands(c, renew ? 2 : 1);
            land = free[0]!;
            offered = free[1]!;
            // Its last step asks the marketplace whether anyone bought this listing, before it cancels it.
            c.b.wallet.trackPublicListing = true;
            const left = await allowance(c);
            if (left !== 0n && left !== price) throw new Waiting("A needs either no marketplace allowance or exactly 1 MANA");
            covered ||= left === price;
          },
        },
        ...offer,
        ...onSale(c, c.b, () => land, "1", undefined, ON_LAND),
        {
          name: "Ethereum has made two blocks since B's listing started", part: "given", actor: "Chain",
          async run(s) {
            return `The second one came ${await listingStarted(c, s)} s after the listing's start time`;
          },
        },
        {
          name: "A reviews B's listing and its fee in ETH", part: "when", actor: "A",
          async run(s) {
            if (await allowance(c) !== (covered ? price : 0n)) throw new Error("A's permission for the marketplace changed since the case started");
            await opensLand(c, c.a, land);
            const { page } = c.a;
            await page.getByTestId("land-buy").click({ timeout: PAGE_MS });
            const next = ready(page.getByTestId("ethereum-checks"), "Continue");
            await appears(page, s, next);
            await next.click();
            const review = page.getByTestId("ethereum-review");
            await appears(page, s, ready(review, button()));
            if (renew) await review.getByText(/uses the MANA you authorized for your open offers/i).waitFor({ timeout: PAGE_MS });
            await s.shot("the price and network fee");
          },
        },
        ...withDialog(dialogNamesOwner(c), sale(c, { from: c.b, to: c.a }, () => land, {
          name: "A buys B's LAND for 1 MANA", by: c.a,
          ...(renew ? { stops: accept, asks: [accept] } : { stops: either(allow, accept), asks: [{ maybe: (asked: Asked) => {
            if (covered) throw new Error("the purchase already has permission");
            return allow(asked);
          } }, accept] }),
          async run(s) {
            const { page } = c.a;
            const before = c.a.wallet.sent.length;
            const permissions = covered ? 0 : 1;
            await ready(page.getByTestId("ethereum-review"), button()).click();
            await finishEmailPurchase(c, s, before, permissions);
            if (c.a.wallet.sent.length !== before + permissions + 1) throw new Error("the purchase sent the wrong number of transactions");
            c.expected!.mana -= price;
            c.expected!.lands.push(land.tokenId);
            c.parcels!.bought = land.tokenId;
            // Its page may say “You bought this” until the index names A, as in a wallet's browser. It may not offer Buy.
            buyingTabs.set(page, { measure: false });
            s.note("Bought LAND token " + land.tokenId);
          },
        })),
        {
          name: "The marketplace now has permission for 0 MANA", part: "then", actor: "Chain",
          async run() {
            if (await allowance(c) !== 0n) throw new Error("the sale left some of the allowance unused");
          },
        },
        ...(renew ? [{
          name: "A sees Authorize again and restores permission for just the open offer", part: "when", actor: "A",
          stops: letsSpendMana(SEPOLIA.marketplace, "1", "1", SEPOLIA),
          async run(s) {
            const { page } = c.a;
            await openOffers(page, c.sites, "Made");
            await page.getByText(/more than you have authorized now/i).waitFor({ timeout: PAGE_MS });
            await s.shot("the offer without permission");
            await ready(page.getByRole("main"), "Authorize again").click({ timeout: PAGE_MS });
            const confirm = ready(page.getByTestId("approve-offers"), "Authorize");
            await appears(page, s, confirm);
            await confirm.click();
            await finishWith(page, s, { what: "the authorization", done: page.getByText("Your open offers on Ethereum are authorized."), failed: failedSend(c) });
            if (await allowance(c) !== price) throw new Error("the permission does not cover exactly this offer");
            await holdsOffer(c, s, c.a, offered, "1");
          },
        } satisfies Step] : []),
        closesB(c, "listing of its LAND for 1 MANA", "listing"),
        ...cleanup,
      ];
    },
  };
}

export type Parcels = { shared?: string; bought?: string; rental?: string };

export function parcel(c: Context, use: keyof Parcels, got: (token: Token) => void): Step {
  const setting = { shared: "E2E_EMAIL_LAND", bought: "E2E_EMAIL_BOUGHT_LAND", rental: "E2E_EMAIL_RENTED_LAND" }[use];
  return {
    name: `A owns the ${use === "bought" ? "purchased" : "selected"} LAND and it has no listing or offer`, actor: "Chain", part: "given",
    async run() {
      const id = c.parcels?.[use];
      if (!id || !/^(0|[1-9]\d*)$/.test(id)) throw new Waiting("the LAND token number in " + setting);
      if (Object.values(c.parcels!).filter(value => value === id).length !== 1) throw new Error("the email LANDs must be distinct");
      const land = { contract: SEPOLIA_LAND, tokenId: id };
      if (!c.expected?.lands.includes(id) || (await holderOf(c, land)).toLowerCase() !== c.a.address.toLowerCase()) throw new Waiting("A must hold the selected LAND");
      if (!(await idleTokens(c.sites, SEPOLIA_LAND, c.a.address)).some(t => t.tokenId === id) || (await offersOn(c.sites, land))?.length !== 0)
        throw new Waiting("the selected LAND must be free of listings and offers");
      got(land);
    },
  };
}

/** Takes down each listing once. A removal that stopped before anything was sent is tried once more, in the same step. */
export function removals(wallet: () => Pick<Context["a"]["wallet"], "signed" | "rentals" | "sent" | "submissions">, kind: "signed" | "rentals" = "signed") {
  let gone = 0;
  return {
    left: () => wallet()[kind].length > gone,
    async remove(press: () => Promise<void>) {
      const { sent: { length }, submissions } = wallet();
      const unsent = () => wallet().submissions === submissions;
      try { await press().catch(error => { if (!unsent()) throw error; return press(); }); }
      finally { if (!unsent()) gone++; }
      if (wallet().sent.length !== length + 1) throw new Error("no listing cancellation was sent");
    },
  };
}

export function emailListing(change: boolean): Variant {
  return {
    v: change ? "e" : "d", title: change ? "an email account wants another price" : "an email account",
    roles: { a: "sells the LAND with an email account", b: "looks at the sale" }, email: true, sends: "both",
    steps(c) {
      let land!: Token;
      const listings = removals(() => c.a.wallet);
      const token = () => land;
      const allow = letsSell(SEPOLIA_LAND, true, SEPOLIA.marketplace, SEPOLIA);
      const cycle = (price: string, last: boolean): Step[] => {
        const list: Stops = asked => signs("listing", land, price, SEPOLIA)(asked);
        // Exactly the listing that the account signed last: another one of this LAND could name another price.
        const cancel: Stops = asked => onlyThe(() => {
          const trade = c.a.wallet.signed.at(-1);
          return trade && { signer: c.a.address, trade };
        }, cancels(land, true, SEPOLIA))(asked);
        return [
          {
            name: `A lists it at ${price} MANA`, part: "when", actor: "A", stops: either(allow, list), asks: [{ maybe: allow }, list],
            async run(s) {
              await manages(c, c.a, land, "Sell", s);
              const { page } = c.a;
              const form = page.getByTestId("shop-sell");
              await form.getByLabel("Price").fill(price, { timeout: PAGE_MS });
              await ready(form, "Continue").click({ timeout: PAGE_MS });
              const review = page.getByTestId("shop-sell-confirm");
              await finishWith(page, s, { what: "the listing approval", done: review, next: ready(page.getByTestId("shop-allow-confirm"), "Authorize"), failed: failedSend(c) });
              await s.shot("the listing before signing");
              await ready(review, /^(Sell for|Put up for sale)/).click();
              await finishListing(page, s);
            },
          },
          ownerPage(c.a, token, price),
          canBuyLand(c, c.b, token, price),
          {
            name: `A removes the listing at ${price} MANA`, actor: "A", part: last ? "after" : "when",
            ...(last && c.gas ? { always: true as const } : {}), asks: [{ maybe: cancel }],
            async run(s) {
              if (!land || !listings.left()) return "There was no listing";
              const { page } = c.a;
              await listings.remove(async () => {
                await opensLand(c, c.a, land);
                await page.getByTestId("land-remove").click({ timeout: PAGE_MS });
                await removeListing(page, s);
              });
              await listedAt(c, s, land, null);
            },
          },
          ...(last ? [ownerPage(c.a, token, "off"), cantBuyLand(c, c.b, token)] : []),
        ];
      };
      return [parcel(c, "shared", t => { land = t; }), ...cycle("1", !change), ...(change ? cycle("1.5", true) : [])];
    },
  };
}

const oneDay = { days: 1, perDay: "1" };

function listForRent(c: Context, token: () => Token, periods: Period[]): Step {
  const allow = letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA);
  const list: Stops = asked => rentsOut(token(), periods)(asked);
  return {
    name: "A lists the LAND for rent at 1 MANA a day", part: "when", actor: "A",
    stops: either(allow, list), asks: [{ maybe: allow }, list],
    async run(s) {
      const { page } = c.a;
      await manages(c, c.a, token(), "Rent", s);
      await fillsRental(c.a, periods, "Continue", s);
      const review = page.getByTestId("shop-rent-out-confirm");
      await finishWith(page, s, { what: "the rental approval", done: review, next: ready(page.getByTestId("shop-allow-confirm"), "Authorize"), failed: failedSend(c) });
      await s.shot("the daily rent and the periods");
      await ready(review, "List for rent").click();
      const done = ready(page.getByTestId("shop-rent-out-done"), "Done");
      await finishWith(page, s, { what: "the rental listing", done, failed: page.getByTestId("shop-rent-out-unknown").or(failedSend(c)) });
      await done.click();
      await forRentAt(c, s, token(), periods);
    },
  };
}

function removeRental(c: Context, token: () => Token, taken?: (s: StepTools) => Promise<string | undefined>): Step {
  const listings = removals(() => c.a.wallet, "rentals");
  return {
    name: "A removes the rental listing", part: "after", actor: "A",
    ...(c.gas ? { always: true } : {}), asks: [{ maybe: asked => stopsRenting(token())(asked) }],
    async run(s) {
      const why = listings.left() ? await taken?.(s) : "There is no open listing";
      if (why) return why;
      const { page } = c.a;
      const done = ready(page.getByTestId("shop-remove-rental-done"), "Done");
      await listings.remove(async () => {
        await manages(c, c.a, token(), "Remove rent listing", s);
        await ready(page.getByTestId("shop-remove-rental"), "Remove listing").click({ timeout: PAGE_MS });
        await finishWith(page, s, { what: "removing the rental", done, failed: failedSend(c) });
      });
      await done.click();
      await forRentAt(c, s, token(), null);
    },
  };
}

export function emailRentalListing(checkEdit: boolean): Variant {
  return {
    v: checkEdit ? "e" : "d", title: checkEdit ? "an email account's listing can't be changed, only taken down" : "an email account",
    roles: { a: "lists its LAND for rent by email", b: "looks at the rental" }, sends: "both", email: true,
    steps(c) {
      let land!: Token;
      const token = () => land;
      const terms = [oneDay, { days: 7, perDay: "1" }];
      return [
        parcel(c, "shared", t => { land = t; }),
        listForRent(c, token, terms),
        rentalPage(c.a, token, terms),
        canRent(c, c.b, token, terms),
        ...(checkEdit ? [{
          name: "A sees Remove rent listing and no Edit rent listing", actor: "A", part: "then",
          async run(s) {
            const { page } = c.a;
            await opensLand(c, c.a, land);
            const box = ownerActions(c.a);
            await appears(page, s, ready(box, "Remove rent listing"));
            await s.shot("what A can do with the rental");
            if (await box.getByText("Edit rent listing", { exact: true }).first().isVisible()) throw new Error("the page offers Edit rent listing to an email account");
          },
        } satisfies Step] : []),
        removeRental(c, token),
        rentalPage(c.a, token, null),
        cantRent(c, c.b, token),
      ];
    },
  };
}

function gaveLand(c: Context, token: Token) {
  const i = c.expected!.lands.indexOf(token.tokenId);
  if (i < 0) throw new Error("the LAND was not in the account");
  c.expected!.lands.splice(i, 1);
}

export const emailTransfer: Variant = {
  v: "c", title: "an email account", roles: { a: "transfers the purchased LAND by email", b: "receives it" }, sends: "both", email: true,
  steps(c) {
    let land!: Token;
    const token = () => land;
    return [
      parcel(c, "bought", t => { land = t; }),
      {
        name: "A transfers the purchased LAND to B", part: "when", actor: "A",
        stops: asked => {
          if (asked.call && asked.call.args.length > 3 && asked.call.args[3] !== "0x") throw new Error("unexpected data in the transfer");
          return transfers(land, c.a.address, c.b.address, true, SEPOLIA)(asked);
        },
        async run(s) {
          const { page } = c.a;
          await manages(c, c.a, land, "Transfer", s);
          await sendTo(page, c.b.address, s);
          await finishSending(page, s);
          gaveLand(c, land);
          delete c.parcels!.bought;
        },
      },
      ownerPage(c.a, token, "sold", "transfer"),
      ...ownedAfter(c, token),
      landReceived(c, c.b, token),
    ];
  },
};

/** The plan quotes a 2.5% fee, in parts per million. Check the contract before opening an offer or rental. */
export function netOfOne(rate: bigint) {
  if (rate !== 25_000n) throw new Error("the fee is now " + formatUnits(rate, 4) + "%, the plan says 2.5%");
  const price = parseEther("1");
  return price - price * rate / 1_000_000n;
}

function checkFee(c: Context, rental: boolean, keep: (net: bigint) => void): Step {
  return {
    name: "The contract charges the planned 2.5% fee", actor: "Chain", part: "given",
    async run() {
      const rate = await c.chain.readContract({
        address: rental ? SEPOLIA_RENTALS : SEPOLIA.marketplace,
        abi: parseAbi(["function feeRate() view returns (uint256)", "function getFee() view returns (uint256)"]),
        functionName: rental ? "getFee" : "feeRate",
      });
      keep(netOfOne(rate));
    },
  };
}

/** B's side of a paid case is taken down whatever happens: nothing else cleans up after the other wallet of an email case. */
export const closesB = (c: Context, what: string, short: string, page = "My items"): Step => ({
  name: `B's ${short} isn't left open`, part: "after", actor: "B", always: true,
  async run(s) {
    const { cancelled, left } = await cancelLeftOpen(c, c.b);
    if (left.length) {
      s.note(`B's ${what} may still be open. Check B's ${page} and take it down by hand.`);
      throw new Error(`B's ${short} may still be open`);
    }
    s.note(cancelled ? `B cancelled its ${short}` : "There was nothing to cancel");
  },
});

export const emailAccept = needsGas({
  v: "d", title: "an email account accepts it", roles: { a: "accepts the offer by email", b: "makes the offer" }, sends: "both", email: true,
  steps(c) {
    let land!: Token;
    const token = () => land;
    const allow = letsSell(SEPOLIA_LAND, true, SEPOLIA.marketplace, SEPOLIA);
    let net!: bigint;
    const accept: Stops = asked => onlyOf(c.b, land, accepts("offer", [{ asset: land, price: "1" }], true, SEPOLIA))(asked);
    return [
      parcel(c, "shared", t => { land = t; }),
      checkFee(c, false, value => { net = value; }),
      {
        ...allowsMarketplace(c, c.b, true, SEPOLIA),
        async run() {
          const mana = { what: "MANA", for: SEPOLIA.marketplace } as const;
          // Changing a partial allowance takes two transactions, and B may send two in all: its permission and a cancellation.
          if (!await isSet(c, c.b, mana, true) && !await isSet(c, c.b, mana, false)) throw new Waiting("B needs no marketplace allowance or an unlimited one");
          return startsWith(c, c.b, mana, true);
        },
      },
      {
        name: "B offers 1 MANA for the selected LAND", part: "given", actor: "B",
        asks: [asked => signs("offer", land, "1", SEPOLIA)(asked)],
        async run(s) {
          if (c.price !== "1") throw new Error("B must offer 1 MANA");
          // An accepted offer is used up by the other wallet's transaction, so its use is read from the marketplace.
          c.b.wallet.trackPublicListing = true;
          await offersOnLand(c, c.b, land, "1", s);
          await holdsOffer(c, s, c.b, land, "1");
        },
      },
      {
        // The marketplace refuses an offer whose start time is after the newest block, and the Shop can't check it until then.
        name: "Two blocks have passed since B's offer started", part: "given", actor: "Chain",
        async run(s) {
          return `The second one came ${await listingStarted(c, s)} s after the offer's start time`;
        },
      },
      {
        name: "A accepts B's offer of 1 MANA", part: "when", actor: "A",
        stops: either(allow, accept), asks: [{ maybe: allow }, accept],
        async run(s) {
          const { page } = c.a;
          await openOffers(page, c.sites, "Received");
          const review = page.getByTestId("shop-bid-row").locator(`a[href*="/token/${land.contract}/${land.tokenId}/bids"]`);
          await review.click({ timeout: PAGE_MS });
          await ready(page.getByRole("main"), /^Accept$/).click({ timeout: PAGE_MS });
          const confirm = page.getByTestId("shop-accept-confirm");
          const sent = sentFromNow(c.a);
          // The dialog's own sentence when the Shop won't accept the offer now. It isn't marked as an alert.
          const failed = failedSend(c).or(page.getByTestId("shop-accept-blocked").getByText(/\.$/));
          await finishWith(page, s, { what: "the permission to sell", done: confirm, next: ready(page.getByTestId("shop-allow-confirm"), "Authorize"), failed });
          await confirm.getByLabel("Enter the offer amount to confirm").fill("1");
          await s.shot("the sale and its fee");
          await ready(confirm, "Accept offer").click();
          await finishWith(page, s, { what: "the sale", done: page.getByTestId("shop-accept-done"), failed });
          const result = await checkSale(c, s, land, sent);
          gaveLand(c, land);
          c.expected!.mana += net;
          return result;
        },
      },
      ownerPage(c.a, token, "sold"),
      ...ownedAfter(c, token),
      notified(c, c.b, "the offer was accepted", accepted(token)),
      landReceived(c, c.b, token),
      closesB(c, "offer of 1 MANA for the LAND", "offer", "My offers"),
    ];
  },
}, "B's offer on the selected LAND and its sale for 1 MANA");

/** Only the signed listing that the other account just published may be taken. */
export function takeDay(c: Context, token: Token, emailPays: boolean): Stops {
  const [owner, tenant] = emailPays ? [c.b, c.a] : [c.a, c.b];
  return asked => {
    const checked = rents(token, owner.address, oneDay, tenant.address)(asked);
    const [listing, , index, , fingerprint] = asked.call!.args as [
      { signature: string; indexes: bigint[]; expiration: bigint; pricePerDay: bigint[]; minDays: bigint[]; maxDays: bigint[]; target: string }, string, bigint, bigint, string,
    ];
    const signed = owner.wallet.rentals;
    const match = signed.find(r => r.signature && sent(r.signature).toLowerCase() === listing.signature.toLowerCase());
    const message = match?.message;
    const sameTerms = (["indexes", "minDays", "maxDays", "pricePerDay"] as const).every(field => {
      const expected = message?.[field];
      return Array.isArray(expected) && expected.length === listing[field].length &&
        expected.every((value, i) => BigInt(value) === listing[field][i]);
    });
    if (!match || !message || !sameTerms || String(message.expiration) !== String(listing.expiration) ||
        String(message.signer).toLowerCase() !== owner.address.toLowerCase() || match.contract.toLowerCase() !== token.contract.toLowerCase() || match.tokenId !== token.tokenId ||
        match.index !== String(listing.indexes[2]) || BigInt(fingerprint) !== 0n || BigInt(listing.target) !== 0n ||
        listing.minDays[Number(index)] !== 1n || listing.maxDays[Number(index)] !== 1n)
      throw new Error("the payment is not for the one-day listing signed in this run");
    return checked;
  };
}

export function emailRent(c: Context): Step[] {
  let land!: Token;
  const token = () => land;
  const terms = [oneDay, { days: 7, perDay: "1" }];
  let covered = false;
  const approval = letsSpendMana(SEPOLIA_RENTALS, "1", "1", SEPOLIA);
  const permission = () => c.chain.readContract({
    address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [c.a.address, SEPOLIA_RENTALS],
  });
  const rent: Stops = asked => {
    if (!covered && c.a.wallet.sent.length !== 1) throw new Error("the rent came before the approval");
    return takeDay(c, land, true)(asked);
  };
  return [
    {
      name: "B owns a free LAND to rent out", part: "given", actor: "Chain",
      async run() {
        land = (await freeLands(c, 1))[0]!;
        const amount = await permission();
        if (amount !== 0n && amount !== parseEther("1")) throw new Waiting("A needs no rental allowance or exactly 1 MANA");
        covered = amount !== 0n;
      },
    },
    ...isRentedOut(c, c.b, token, terms),
    {
      name: "A reviews one day and types the total", part: "when", actor: "A",
      async run(s) {
        await picksPeriod(c, c.a, land, terms, s);
        await reviewsRental(c.a, oneDay, s);
        const confirm = c.a.page.getByRole("dialog").locator('[data-step="confirm"]');
        const line = confirm.getByText(/^Type the total to confirm\./).first();
        return emailRentNotice(await line.innerText({ timeout: PAGE_MS }), await permission(), oneDay);
      },
    },
    {
      name: "A presses Continue on Confirm to pay 1 MANA for one day", part: "when", actor: "A",
      stops: asked => (covered ? rent : approval)(asked),
      asks: [{ maybe: asked => {
        if (covered) throw new Error("the rental already has permission");
        return approval(asked);
      } }, rent],
      async run(s) {
        const before = c.a.wallet.sent.length;
        await continueRental(c.a, "confirm");
        await rentalResult(c.a, land, s, before + (covered ? 0 : 1));
        c.expected!.mana -= parseEther("1");
        if (await permission() !== 0n) throw new Error("the rental left a MANA allowance");
      },
    },
    renterPage(c.a, token, oneDay, () => rentedUntil(c, land)),
    ...rentedAfter(c, token, { from: c.b, to: c.a, operator: () => c.a.address, days: 1 }),
    closesB(c, "rental listing of its LAND", "rental listing"),
  ];
}

export const emailLessor = needsGas({
  v: "c", title: "an email account", roles: { a: "rents out the LAND by email", b: "rents it for one day" },
  sends: "both", email: true,
  steps(c) {
    let land!: Token;
    let net!: bigint;
    let kept = false;
    const token = () => land;
    const terms = [oneDay];
    const open = () => stillForRent(c.rental!, land.tokenId, c.a.address);
    return [
      parcel(c, "rental", t => { land = t; }),
      checkFee(c, true, value => { net = value; }),
      {
        name: "B has 1 MANA to pay with, and no permission for the Rentals contract", part: "given", actor: "Chain",
        async run() {
          const [mana, allowed] = await Promise.all([
            c.chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "balanceOf", args: [c.b.address] }),
            c.chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [c.b.address, SEPOLIA_RENTALS] }),
          ]);
          if (mana < parseEther("1")) throw new Waiting("B needs 1 MANA");
          if (allowed) throw new Waiting("B already lets the Rentals contract spend MANA");
        },
      },
      listForRent(c, token, terms),
      {
        name: "B picks one day and types the total", part: "when", actor: "B",
        async run(s) {
          await picksPeriod(c, c.b, land, terms, s);
          await reviewsRental(c.b, oneDay, s);
        },
      },
      {
        name: "B approves exactly 1 MANA", part: "when", actor: "B",
        stops: letsSpendMana(SEPOLIA_RENTALS, "1", "1", SEPOLIA),
        async run(s) {
          await open();
          await approvesRental(c.b, s, false);
        },
      },
      {
        name: "B pays for one day", part: "when", actor: "B",
        stops: asked => {
          const checked = takeDay(c, land, false)(asked);
          c.rental!.run.asked();
          return checked;
        },
        async run(s) {
          await open();
          await paysRental(c.b, land, oneDay, s);
        },
      },
      {
        name: "B has the LAND for exactly 24 hours and paid 1 MANA, of which A gets 0.975", part: "then", actor: "Chain",
        async run(s) {
          const { run, listing, keep } = c.rental!;
          const hash = run.hash();
          if (!hash) throw new Error("B's rent has no transaction hash");
          const end = await s.wait("the node to have B's rent", () => dayRented(c.chain, { hash, lessor: c.a.address, tenant: c.b.address, land: land.tokenId })
            .catch((error: Error) => { if (error.message.startsWith("email-rent-")) throw error; return undefined; }), 30_000);
          keep({ id: listing()!.id!, land: land.tokenId, lessor: c.a.address, hash, end: String(end) });
          kept = true;
          c.expected!.mana += net;
          gaveLand(c, land);
          return "It ends on " + new Date(Number(end) * 1000).toISOString() + ", and must then be claimed";
        },
      },
      renterPage(c.b, token, oneDay, () => rentedUntil(c, land)),
      ...rentedAfter(c, token, { from: c.a, to: c.b, operator: () => c.b.address, days: 1 }),
      {
        name: "What B left is written down", part: "after", actor: "B", always: true,
        async run(s) {
          const run = c.rental?.run;
          const hash = run?.hash();
          const listing = c.rental?.listing();
          // The check after the rent keeps its end too. This is for a run that stopped between the two.
          if (hash && listing?.id && !kept) c.rental!.keep({ id: listing.id, land: land.tokenId, lessor: c.a.address, hash });
          const allowed = await c.chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [c.b.address, SEPOLIA_RENTALS] });
          if (allowed) s.note(`B still lets the Rentals contract spend ${formatEther(allowed)} MANA.`);
          return run?.submitted() ? "B sent its rent" : "B didn't rent";
        },
      },
      removeRental(c, token, async s => {
        const { run, listing } = c.rental!;
        const receipt = (hash: `0x${string}`) => s.wait("the receipt of B's rent", () => c.chain.getTransactionReceipt({ hash }).catch(() => undefined), 30_000).catch(() => undefined);
        if (await run.stands(receipt)) return "B sent its rent, so nothing is taken down";
        // A node may be a block behind. Without an answer the page is tried: it offers no removal of a rented LAND.
        const now = await s.wait("the contract to say whether it is rented", () => listing()!.state().catch(() => undefined), 30_000).catch(() => "unknown");
        return now === "rented" ? "Somebody else rented the LAND" : undefined;
      }),
    ];
  },
}, "a rental and a claim in two paid runs a day apart");

export function claimWait(end: bigint, time: bigint) {
  if (!end) return "a rental of the selected LAND";
  return time > end ? null : "a block after " + new Date(Number(end) * 1000).toISOString();
}

async function claimable(chain: Context["chain"], id: string, tenant: string, owner?: string) {
  if (!/^(0|[1-9]\d*)$/.test(id)) return "the LAND token number in E2E_EMAIL_RENTED_LAND";
  const tokenId = BigInt(id);
  const { number: blockNumber, timestamp } = await chain.getBlock({ blockTag: "latest" });
  const [[lessor, renter, end], holder] = await Promise.all([
    chain.readContract({ address: SEPOLIA_RENTALS, abi: RENTALS, functionName: "getRental", args: [SEPOLIA_LAND, tokenId], blockNumber }),
    chain.readContract({ address: SEPOLIA_LAND, abi: erc721Abi, functionName: "ownerOf", args: [tokenId], blockNumber }),
  ]);
  if (holder.toLowerCase() !== SEPOLIA_RENTALS || renter.toLowerCase() !== tenant.toLowerCase() ||
      (owner && lessor.toLowerCase() !== owner.toLowerCase())) return "the selected LAND in Rentals under A's rental to B";
  return claimWait(end, timestamp);
}

function emailClaim(c: Context): Step[] {
  const land = { contract: SEPOLIA_LAND, tokenId: c.parcels?.rental ?? "" };
  const check = async () => {
    const why = await claimable(c.chain, land.tokenId, c.b.address, c.a.address);
    if (why) throw new Waiting(why);
    if (land.tokenId === c.parcels?.bought || land.tokenId === c.parcels?.shared) throw new Error("the email LANDs must be distinct");
  };
  return [
    { name: "B's rental of A's LAND has expired on chain", part: "given", actor: "Chain", run: check },
    {
      name: "A claims the selected LAND back", part: "when", actor: "A", stops: claimsBack(land),
      async run(s) {
        const { page } = c.a;
        await manages(c, c.a, land, "Claim Parcel", s);
        const confirm = ready(page.getByTestId("shop-claim"), "Claim back");
        await appears(page, s, confirm);
        await check();
        await confirm.click();
        const done = ready(page.getByTestId("shop-claim-done"), "Done");
        await finishWith(page, s, { what: "the claim", done, failed: failedSend(c) });
        await done.click();
        c.expected!.lands.push(land.tokenId);
      },
    },
    rentalPage(c.a, () => land, "claimed"),
    {
      name: "A holds that LAND again, and only A may edit it", part: "then", actor: "Chain",
      async run(s) {
        if (!await s.wait("the node to have the claim", async () => await claimedBack(c.chain, land.tokenId, c.a.address) || undefined, 30_000)) throw new Error("the LAND was not returned to A");
        await shownAsOwner(c, s, land, c.a);
      },
    },
  ];
}

export function emailRentalPhase(s: Scenario, phase?: string, chain?: Context["chain"], id?: string): Scenario {
  if (s.id !== "UC-30c") return s;
  if (phase === "rent") return { ...s, title: s.title + " (rent for one day)" };
  if (phase !== "claim") return { ...s, pending: async () => "choose rent or claim with E2E_EMAIL_RENTAL_PHASE" };
  return {
    ...s, title: s.title + " (claim)", claimOnly: true, roles: { a: "claims the LAND by email" }, sends: "alone",
    pending: async (_, { b }) => chain ? claimable(chain, id ?? "", b) : "the Sepolia node",
    steps: c => emailClaim(c).map(step => c.gas ? step : { ...step, blocked: true }),
  };
}

export function emailOffer(wearable: boolean, selected?: () => Token): Variant {
  const what = wearable ? "wearable" : "LAND";
  return {
    v: wearable ? "h" : "c", title: wearable ? "an email account makes an offer on one, and cancels it" : "an email account makes it",
    roles: { a: "makes the offer with an email account" }, email: true, sends: "alone",
    steps(c) {
      let token!: Token;
      const simulate = !c.gas && !selected;
      let covered = simulate;
      const approval = letsSpendMana(SEPOLIA.marketplace, c.price, c.price, SEPOLIA);
      const offer: Stops = asked => {
        if (!covered && c.a.wallet.sent.length !== 1) throw new Error("the offer came before its approval");
        return signs("offer", token, c.price, SEPOLIA, "email")(asked);
      };
      const first: Stops = asked => (covered ? offer : approval)(asked);
      return [
        {
          name: `A finds a ${what} to make an offer on` + (simulate ? ". Only A's page sees a simulated allowance of 1 MANA" : ""), part: "given", actor: "A",
          async run() {
            token = selected ? selected() : await target(c, wearable);
            if (simulate) {
              simulateOfferAllowance(c.a.wallet, c.gas);
              return "Only A's page sees permission to spend 1 MANA. The offer will stop before signing.";
            }
            if (c.gas) await ourToken(c, token);
            const amount = await allowance(c);
            if (amount > 0n && amount < parseEther(c.price)) throw new Waiting("the marketplace has a partial permission");
            covered = amount >= parseEther(c.price);
            return covered ? "The marketplace already has permission" : "The marketplace needs permission";
          },
        },
        {
          name: `A offers ${c.price} MANA until the end of tomorrow`, part: "when", actor: "A",
          stops: first, asks: [{ maybe: asked => {
            if (covered) throw new Error("the marketplace already has permission");
            return approval(asked);
          } }, offer],
          async run(s) {
            if (c.gas) c.a.wallet.beforeOffer = () => ourToken(c, token);
            try {
              if (wearable) await makeOffer(c.a.page, c.sites, token, c.price, s, "tomorrow");
              else await offersOnLand(c, c.a, token, c.price, s, "tomorrow");
            } finally {
              delete c.a.wallet.beforeOffer;
            }
          },
        },
        {
          name: "The Shop shows A's open offer at that price", part: "then", actor: "The Shop",
          async run(s) {
            await holdsOffer(c, s, c.a, token, c.price);
            if (await allowance(c) < parseEther(c.price)) throw new Error("the open offer cannot be paid");
          },
        },
        ...(c.gas ? [cancelOwnOffer(c, () => token, !!selected)] : []),
      ];
    },
  };
}
