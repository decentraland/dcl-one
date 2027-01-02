// LAND and Estates, which live on Sepolia: what their use cases start from, what a person does on their pages, and what must
// be so after it. Nothing is relayed there, so each wallet pays the gas of all it does.
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator } from "playwright-core";
import { encodeFunctionData, erc721Abi, formatEther, parseAbi, parseEther, toHex, type Hex } from "viem";
import { startsWith, TWO_DAYS } from "./case.mts";
import { press } from "./timing.mts";
import { named } from "./chain.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { holds, people, type Pages } from "./given.mts";
import { SEPOLIA } from "./places.mts";
import { duration } from "./report.mts";
import { INDEXED_MS, landNotForSale, listedAt, lower, PAGE_MS, shownAsOwner, type Context, type Person, type Step } from "./scenarios.mts";
import { appears, confirmedAt, finishWith, idleToken, listToken, ready, sendOffer, shopApi, text, tokenRecord, tokenUrl, type Token } from "./shop.mts";
import { seesApproval, seesOnChain } from "./stage.mts";
import { showRental, stagedRental, type StagedRental } from "./staged.mts";
import { LAND_ACTIONS, rentPrice } from "./watch.mts";
import { rentsOut, type Period } from "./stops.mts";

export const RENTALS = parseAbi([
  "function getRental(address _contractAddress, uint256 _tokenId) view returns (address lessor, address tenant, uint256 endDate)",
  "function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)",
]);
export const ESTATES = parseAbi(["function getEstateSize(uint256 _estateId) view returns (uint256)", "function getFingerprintV2(uint256 _estateId) view returns (bytes32)"]);
const LANDS = parseAbi(["function updateOperator(uint256 _assetId) view returns (address)"]);

const DAY = 86_400_000;
export const holderOf = (c: Context, t: Token) => c.chain.readContract({ address: t.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(t.tokenId)] });
export const ownsLand = (c: Context, x: Person, got: (t: Token) => void) => holds(c, x, got, { contract: SEPOLIA_LAND, called: "a LAND" });
export const ownsEstate = (c: Context, x: Person, got: (t: Token) => void) => holds(c, x, got, { contract: SEPOLIA_ESTATES, called: "an Estate" });

export const zeroFeeBalance = (detail: string) => /Up to .+ ETH · you have 0$/i.test(detail.replace(/\s+/g, " ").trim());

export const opensLand = async (c: Context, x: Person, land: Token) => {
  await x.page.goto(tokenUrl(c.sites, land));
  await x.page.locator('[data-testid="land-branch"][data-kind]').waitFor({ timeout: PAGE_MS });
};
/** What `x`, who doesn't own it, sees on its page while it is on sale, and once it isn't. */
export const canBuyLand = (c: Context, x: Person, land: () => Token, price: string): Step => ({
  name: `${x.name} can buy it for ${price} MANA`, part: "then",
  actor: x.name,
  async run(s) {
    await listedAt(c, s, land(), parseEther(price));
    await opensLand(c, x, land());
    await onSaleAt(x, price);
  },
});
export const cantBuyLand = (c: Context, x: Person, land: () => Token): Step => ({
  name: `${x.name} can no longer buy it`, part: "then",
  actor: x.name,
  async run(s) {
    await listedAt(c, s, land(), null);
    await opensLand(c, x, land());
    await landNotForSale(x);
  },
});
async function onSaleAt(x: Person, price: string): Promise<void> {
  await x.page.getByTestId("land-buy").waitFor({ timeout: PAGE_MS });
  const shown = await text(x.page, "land-price");
  if (shown.match(/\d[\d.,]*/)?.[0] !== price) throw new Error(`the page shows a price of “${shown}”, not ${price} MANA`);
}

/** By its whole name: “Rent” is also part of “Remove rent listing”. */
export const pressed = (within: Locator, name: string) => within.getByRole("button", { name, exact: true, disabled: false }).or(within.getByRole("link", { name, exact: true })).first();
/** What its owner can do with a LAND, on its page. */
export const ownerActions = (x: Person): Locator => x.page.getByTestId(LAND_ACTIONS);
/** Opens that page, and presses `button` there. */
export async function manages(c: Context, x: Person, land: Token, button: string, s: StepTools): Promise<void> {
  await opensLand(c, x, land);
  const go = pressed(ownerActions(x), button);
  await go.waitFor({ timeout: PAGE_MS });
  await s.shot("the LAND's page, as its owner sees it");
  await go.click();
}

/** Buys a LAND from its page at its price. */
export async function buyLand(c: Context, x: Person, land: Token, price: string, s: StepTools): Promise<void> {
  await opensLand(c, x, land);
  await onSaleAt(x, price);
  await s.shot("the LAND on sale, on its page");
  await x.page.getByTestId("land-buy").click();
  await paysOnEthereum(x, s);
}
/** The dialog that sells a token on Ethereum, a LAND or not, from its opening to its end. */
export async function paysOnEthereum(x: Person, s: StepTools): Promise<void> {
  const dialog = x.page.getByTestId("land-trade-buy");
  const buy = dialog.locator('[data-testid="order-buy"]:not([disabled])');
  await appears(x.page, s, buy);
  await s.shot("the purchase, before Buy");
  await press(buy);
  await finishWith(x.page, s, { what: "the purchase", done: dialog.getByTestId("order-complete"), failed: dialog.getByTestId("buy-error") });
}

export async function offersOnLand(c: Context, x: Person, land: Token, price: string, s: StepTools, date?: "tomorrow"): Promise<void> {
  await opensLand(c, x, land);
  const offer = x.page.getByTestId("land-sale-box").getByTestId("make-offer");
  await offer.waitFor({ timeout: PAGE_MS });
  await s.shot("the LAND's page");
  await offer.click();
  await sendOffer(x.page, price, s, date);
}

const onLand = (of: string): Pages & { of: string } => ({
  at: SEPOLIA,
  of,
  async list(c, x, t, price, s) {
    await manages(c, x, t, "Sell", s);
    await listToken(x.page, price, s);
  },
  offer: offersOnLand,
});
export const ON_LAND = onLand(SEPOLIA_LAND);
export const ON_ESTATE = onLand(SEPOLIA_ESTATES);

const rentForm = (x: Person) => x.page.getByTestId("shop-land-rental");
const PERIODS = ["1 day", "7 days", "30 days", "60 days", "90 days", "180 days", "365 days"];
const label = (days: number) => (days === 1 ? "1 day" : `${days} days`);
/** Fills in the form of a rental, up to `button`. */
export async function fillsRental(x: Person, periods: Period[], button: string, s: StepTools): Promise<void> {
  const form = x.mail ? x.page.getByTestId("shop-rent-out") : rentForm(x);
  await form.getByLabel(/^Price per day/).fill(periods[0]!.perDay);
  const wanted = periods.map((p) => label(p.days));
  for (const name of PERIODS) {
    const box = form.getByRole("checkbox", { name, exact: true });
    if ((await box.isChecked()) !== wanted.includes(name)) await box.click();
  }
  await ready(form, button).waitFor({ timeout: PAGE_MS });
  await s.shot("the price and the periods");
  await ready(form, button).click();
}
const isForRent = (x: Person) => x.page.getByText(/ is listed for rent\.$/);
/** Lists a LAND for rent from its page: the authorization when it is asked for, the form, and the signature. */
export async function rentsItOut(c: Context, x: Person, land: Token, periods: Period[], s: StepTools): Promise<void> {
  await manages(c, x, land, "Rent", s);
  await fillsNewRental(x, periods, s);
}
/** Lists for rent again a LAND whose rental is over and that wasn't claimed. */
export async function rentsItOutAgain(c: Context, x: Person, land: Token, periods: Period[], s: StepTools): Promise<void> {
  await manages(c, x, land, "List for rent again", s);
  await appears(x.page, s, ready(rentForm(x), "Continue"));
  await s.shot("what listing it again means");
  await ready(rentForm(x), "Continue").click();
  await fillsNewRental(x, periods, s);
}
async function fillsNewRental(x: Person, periods: Period[], s: StepTools): Promise<void> {
  const form = rentForm(x);
  const [authorize, price] = [ready(form, "Authorize"), form.getByLabel(/^Price per day/)];
  await appears(x.page, s, authorize.or(price).first());
  if (await authorize.isVisible()) {
    s.permission();
    await s.shot("before authorizing the Rentals contract");
    await authorize.click();
    await finishWith(x.page, s, { what: "the authorization", done: price, failed: form.getByRole("alert") });
  }
  await fillsRental(x, periods, "Continue", s);
  await appears(x.page, s, ready(form, "Confirm"));
  await s.shot("the rental, before confirming it");
  await ready(form, "Confirm").click();
  await finishWith(x.page, s, { what: "the rental listing", done: isForRent(x), failed: form.getByRole("alert") });
}
/** Changes the terms of a LAND's rental: the old listing is taken down with a transaction, and the new one is signed. */
export async function changesRental(c: Context, x: Person, land: Token, periods: Period[], s: StepTools): Promise<void> {
  await manages(c, x, land, "Edit rent listing", s);
  await appears(x.page, s, rentForm(x).getByLabel(/^Price per day/));
  await fillsRental(x, periods, "Update listing", s);
  await finishWith(x.page, s, { what: "changing the rental", done: isForRent(x), failed: rentForm(x).getByRole("alert"), next: ready(rentForm(x), /^(Confirm transaction|Sign message)$/) });
}
const rentalTx = (x: Person) => x.page.getByTestId("shop-land-rental-tx");
export async function stopsRentingOut(c: Context, x: Person, land: Token, s: StepTools): Promise<void> {
  await manages(c, x, land, "Edit rent listing", s);
  await appears(x.page, s, ready(rentForm(x), "Remove listing"));
  await s.shot("the rental, before removing it");
  await ready(rentForm(x), "Remove listing").click();
  await finishWith(x.page, s, { what: "removing the rental", done: x.page.getByText("The rental listing was removed."), failed: rentalTx(x).getByRole("alert"), next: ready(rentalTx(x), "Remove listing") });
}
export async function claimsLand(c: Context, x: Person, land: Token, s: StepTools): Promise<void> {
  await manages(c, x, land, "Claim Parcel", s);
  await finishWith(x.page, s, { what: "claiming it", done: x.page.getByText(/ is back in your wallet\.$/), failed: rentalTx(x).getByRole("alert"), next: ready(rentalTx(x), "Claim Parcel") });
}

const saleBox = (x: Person) => x.page.getByTestId("land-sale-box");
const tabOf = (x: Person, name: "Sale" | "Rent") => saleBox(x).getByRole("tab", { name, exact: true });
/** `x`, who doesn't own it, sees it on sale and for rent at once: a tab for each, with its own price and button and not the other's. */
export const sellsAndRents = (c: Context, x: Person, land: () => Token, price: string, periods: Period[]): Step => ({
  name: `Its page has a tab to buy it for ${price} MANA, and one to rent it`, part: "given",
  actor: x.name,
  async run(s) {
    if (c.gas) {
      await listedAt(c, s, land(), parseEther(price));
      await forRentAt(c, s, land(), periods);
    }
    await opensLand(c, x, land());
    const [buy, rent] = [x.page.getByTestId("land-buy"), x.page.getByTestId("land-rent")];
    await tabOf(x, "Sale").click({ timeout: PAGE_MS });
    await onSaleAt(x, price);
    if (await rent.isVisible()) throw new Error("the Sale tab offers to rent it");
    await s.shot("the Sale tab");
    await tabOf(x, "Rent").click();
    await rent.waitFor({ timeout: PAGE_MS });
    if (await buy.isVisible()) throw new Error("the Rent tab offers to buy it");
    const offer = await rentPrice(x.page, periods);
    if (!offer.ok) throw new Error(`The Rent tab shows ${offer.shown}`);
    return `Sale: ${price} MANA. Rent: ${offer.shown}`;
  },
});
/** Nobody but its owner sees a way to buy it, though its listing was never taken down. `x`: who looks. */
export const heldFromSale = (c: Context, x: Person, land: () => Token): Step => ({
  name: `${x.name} can't buy it while the Rentals contract holds it`, part: "then",
  actor: x.name,
  async run(s) {
    const offered = async () => {
      await opensLand(c, x, land());
      await saleBox(x).waitFor({ timeout: PAGE_MS });
      return (await x.page.getByTestId("land-buy").count()) > 0;
    };
    // The page may be a moment behind the rental.
    await s.wait("its page to stop offering it for sale", async () => ((await offered()) ? undefined : true), INDEXED_MS);
    // The page knows of the viewer's own rental at once. The Shop's API waits until the rental is indexed.
    const what = "the Shop's API to stop having it on sale";
    let onSale = false, lastOnSale: number | undefined;
    await s.wait(what, async () => {
      const record = await tokenRecord(c.sites, land());
      if (record) onSale = !!record.order;
      if (record && onSale) lastOnSale = Date.now();
      return record && !onSale ? true : undefined;
    }, INDEXED_MS).catch((e) => {
      if (onSale && e instanceof Error && e.message === `Timed out: ${what}`) throw new Error("the page doesn't offer it, and the Shop's API still has it on sale");
      throw e;
    });
    const since = confirmedAt.get(x.page);
    if (since !== undefined) {
      const took = `${Math.round((Date.now() - since) / 1000)}s after the confirmation`;
      // The step can start long after the rental: only a sale that was still there is late.
      s.note(lastOnSale === undefined
        ? `The Shop's API already didn't have it on sale when it was first asked, ${took}`
        : `The Shop's API no longer had it on sale ${took}${lastOnSale - since > PAGE_MS ? ": it was late" : ""}`);
    }
    return "Neither its page nor the Shop's API has it on sale";
  },
});

/** Follow the rental B just took, even if A has other parcels waiting to be claimed. */
export const rentalEndsOnChain = (c: Context, land: () => Token): Step => ({
  name: "The rental of this LAND ends", part: "when",
  actor: "Chain",
  async run(s) {
    const token = land();
    const [lessor, tenant, end] = await c.chain.readContract({
      address: SEPOLIA_RENTALS, abi: RENTALS, functionName: "getRental", args: [token.contract as Hex, BigInt(token.tokenId)],
    });
    if (lower(lessor) !== lower(c.a.address) || lower(tenant) !== lower(c.b.address) || !end) throw new Error("this is no longer B's rental of A's LAND");
    const until = new Date(Number(end) * 1000).toISOString();
    console.log(`UC-30d waiting for a block after ${until} (timestamp ${end})`);
    const what = "a block after the rental ends";
    const time = await s.wait(what, async () => {
      const { timestamp } = await c.chain.getBlock();
      return timestamp > end ? timestamp : undefined;
    }, INDEXED_MS).catch((e) => {
      if (e instanceof Error && e.message === `Timed out: ${what}`) throw new Waiting(TWO_DAYS);
      throw e;
    });
    // The LAND's page checks the browser's clock. A local chain may have moved ahead by a day.
    if (Date.now() <= Number(end) * 1000) await c.a.page.clock.setFixedTime(Number(time) * 1000);
    return `The rental of ${named(token)} ended at ${until}`;
  },
});

/** Ownership must return to A. Record each sale view even when they disagree. */
export const saleAfterClaim = (c: Context, land: () => Token): Step => ({
  name: "B checks the old sale on the page and in the Shop's API", part: "then",
  actor: c.b.name,
  async run(s) {
    const token = land();
    if (lower(await holderOf(c, token)) !== lower(c.a.address)) throw new Error("A did not get this LAND back");
    await shownAsOwner(c, s, token, c.a);
    await opensLand(c, c.b, token);
    const page = c.b.page;
    const price = page.getByTestId("land-price");
    await price.or(page.getByTestId("land-not-for-sale")).waitFor({ timeout: PAGE_MS });
    const buy = await page.getByTestId("land-buy").isVisible();
    const shown = await price.isVisible() ? `${await text(page, "land-price")}, Buy ${buy ? "shown" : "absent"}` : "not listed";
    const { order } = await s.wait("the parcel in the Shop's API", () => tokenRecord(c.sites, token), INDEXED_MS);
    const api = order ? `${order.status} at ${formatEther(BigInt(order.price))} MANA` : "no order";
    return `Page: ${shown}. Shop API: ${api}.`;
  },
});

const rentDialog = (x: Person) => x.page.getByRole("dialog");
const rentStep = (x: Person, step: string) => rentDialog(x).filter({ has: x.page.locator(`[data-step="${step}"]`) });
const totalOf = (p: Period) => formatEther(parseEther(p.perDay) * BigInt(p.days));
const compact = (value: string) => value.replace(/\s+/g, " ").trim();

export function rentChoices(terms: Period[], choices: string[]): boolean {
  const totals = choices.map((line) => {
    const match = /^(\d+ days?)\s*·\s*([\d.,]+)\s*MANA$/.exec(compact(line));
    return match && `${match[1]} at ${match[2]!.replaceAll(",", "")}`;
  });
  return terms.length === totals.length && terms.every((p) => totals.includes(`${label(p.days)} at ${totalOf(p)}`));
}

/** The LAND page lists the lengths. The visitor chooses one in Select dates. A LAND on sale too opens on its Sale tab, and its sale and its rental can load in either order. */
export async function opensRent(x: Person, terms: Period[], wait = PAGE_MS) {
  const rent = x.page.getByTestId("land-rent");
  for (const until = Date.now() + wait; ;) {
    const price = await rentPrice(x.page, terms);
    const loading = price.shown === "no rent price";
    if (!price.ok && (!loading || Date.now() > until)) throw new Error(`The LAND shows ${price.shown}`);
    if (loading) {
      await sleep(100);
      continue;
    }
    try {
      return await rent.click({ timeout: 2_000 });
    } catch (error) {
      if (new URL(x.page.url()).pathname.endsWith("/rent")) return;
      if (Date.now() > until) throw error;
    }
  }
}

const choice = (x: Person, days: number) => rentStep(x, "periods").locator("label").filter({ hasText: new RegExp("^" + label(days) + "\\s*·") });
async function choices(x: Person, terms: Period[]) {
  const labels = rentStep(x, "periods").locator("label").filter({ has: x.page.getByRole("radio") });
  await rentStep(x, "periods").getByRole("heading", { name: "Select dates", exact: true }).waitFor({ timeout: PAGE_MS });
  await labels.first().waitFor({ timeout: PAGE_MS });
  const shown = (await labels.allInnerTexts()).map(compact);
  if (!rentChoices(terms, shown)) throw new Error(`Select dates offers ${shown.join("; ")}`);
  return shown;
}

export async function picksPeriod(c: Context, x: Person, land: Token, terms: Period[], s: StepTools): Promise<void> {
  await opensLand(c, x, land);
  await opensRent(x, terms);
  await choices(x, terms);
  const radio = choice(x, terms[0]!.days).getByRole("radio");
  if (await ready(rentStep(x, "periods"), "Continue").isVisible()) throw new Error("Continue is available before picking a period");
  await choice(x, terms[0]!.days).click();
  if (!await radio.isChecked()) throw new Error("Select dates did not keep the chosen period");
  await s.shot("Select dates with the period and total");
}

export async function continueRental(x: Person, step: "periods" | "review" | "confirm") {
  await ready(rentStep(x, step), "Continue").click({ timeout: PAGE_MS });
}

export async function returnsToRental(c: Context, x: Person, land: Token, terms: Period[]) {
  const wanted = new URL(tokenUrl(c.sites, land) + "/rent");
  const actual = new URL(x.page.url());
  if (actual.origin !== wanted.origin || lower(actual.pathname) !== lower(wanted.pathname)) throw new Error("Sign-in did not return to the same LAND’s rent page");
  await choices(x, terms);
  if (!await choice(x, terms[0]!.days).getByRole("radio").isChecked()) throw new Error("Select dates lost the chosen period after sign-in");
  await ready(rentStep(x, "periods"), "Continue").waitFor({ timeout: PAGE_MS });
  return `${label(terms[0]!.days)} is still selected and Continue is available`;
}

async function rentalDetails(x: Person, stage: "review" | "confirm" | "rent", period: Period, operator?: string) {
  const details = rentStep(x, stage).getByTestId("rent-details");
  await details.waitFor({ timeout: PAGE_MS });
  const [length, total, who] = (await details.locator("dd").allInnerTexts()).map(compact);
  const until = await x.page.evaluate((days) => new Date(Date.now() + days * 86_400_000).toLocaleDateString("en-US", { month: "short", day: "2-digit" }), period.days);
  if (length !== `${label(period.days)} · until ${until}`) throw new Error(`${stage} shows “${length}” for the period`);
  if (total?.replace(/[,\s]/g, "") !== totalOf(period) + "MANA") throw new Error(`${stage} shows “${total}” for the total`);
  if (operator ? !lower(who ?? "").startsWith(lower(operator)) : !who?.startsWith("You ·")) throw new Error(`${stage} names a different operator`);
  return details;
}

/** The email account sends everything left in one press of Continue. */
export function emailRentNotice(shown: string, allowance: bigint, day: Period) {
  const expected = allowance < parseEther(totalOf(day)) ? "approve the MANA and pay the rent" : "pay the rent";
  if (compact(shown) !== `Type the total to confirm. We’ll ${expected}.`) throw new Error(`Confirm says “${shown}”. It should say it will ${expected}`);
  return compact(shown);
}

/** Stop with the total typed. For an email account the next press would send the payment. */
export async function reviewsRental(x: Person, period: Period, s: StepTools, operator?: string) {
  await continueRental(x, "periods");
  const details = await rentalDetails(x, "review", period);
  if (operator) {
    await details.getByRole("button", { name: "Change", exact: true }).click();
    const form = x.page.getByTestId("shop-rent-operator");
    await form.getByRole("checkbox", { name: "I will be the operator of this LAND" }).uncheck();
    await form.getByLabel("Operator address").fill(operator);
    await ready(form, "Continue").click();
    await rentalDetails(x, "review", period, operator);
  }
  await s.shot("Review with the end date, total and operator");
  await continueRental(x, "review");
  await rentalDetails(x, "confirm", period, operator);
  const confirm = rentStep(x, "confirm");
  if (await ready(confirm, "Continue").isVisible()) throw new Error("Continue is available before typing the total");
  await confirm.getByLabel(`Enter ${totalOf(period)} to confirm`, { exact: true }).fill(totalOf(period));
  await ready(confirm, "Continue").waitFor({ timeout: PAGE_MS });
  await s.shot("Confirm with the total typed");
}

/** Confirm may approve MANA. Either way it must stop before sending the rental. */
export async function approvesRental(x: Person, s: StepTools, alreadyAllowed: boolean) {
  const approval = rentStep(x, "approval");
  const rent = rentStep(x, "rent");
  await continueRental(x, "confirm");
  await finishWith(x.page, s, {
    what: "the rental confirmation",
    done: alreadyAllowed ? ready(rent, "Rent") : ready(approval, "Continue"),
    failed: rentDialog(x).getByRole("alert").or(alreadyAllowed ? approval : rent),
  });
  if (!alreadyAllowed) {
    await s.shot("the approval before Rent");
    await ready(approval, "Continue").click();
    await ready(rent, "Rent").waitFor({ timeout: PAGE_MS });
  }
}

export async function paysRental(x: Person, land: Token, period: Period, s: StepTools, operator?: string) {
  await rentalDetails(x, "rent", period, operator);
  await s.shot("Rent before paying");
  const sent = x.wallet.sent.length;
  await press(ready(rentStep(x, "rent"), "Rent"));
  await rentalResult(x, land, s, sent);
}

export async function rentalResult(x: Person, land: Token, s: StepTools, sent: number) {
  const dialog = rentDialog(x);
  const title = lower(land.contract) === SEPOLIA_ESTATES ? "Estate rented!" : "LAND rented!";
  await finishWith(x.page, s, { what: "the rental", done: dialog.getByRole("heading", { name: title, exact: true }), failed: dialog.getByRole("alert") });
  const link = dialog.getByRole("link", { name: "View transaction", exact: true });
  await link.waitFor({ timeout: PAGE_MS });
  const hash = x.wallet.sent[sent];
  if (!hash || x.wallet.sent.length !== sent + 1 || !lower(await link.getAttribute("href") ?? "").endsWith("/" + lower(hash))) throw new Error("View transaction does not identify the rental payment");
  await s.shot(title);
}

type Rental = { id: string; status: string; lessor: string | null; tenant: string | null; startedAt: number | null; rentedDays: number | null; tokenId: string; periods: { minDays: number; maxDays: number; pricePerDay: string }[] };
/** The newest rental of a LAND that is on offer or taken, null when it has none, or undefined while the Shop doesn't answer. It
 * tells only of those on offer unless it is asked for both, as its pages do. */
export const rentalOf = async (sites: string, land: Token): Promise<Rental | null | undefined> => (await shopApi<{ data?: { rental: Rental | null }[] }>(sites, `nfts?contractAddress=${land.contract}&tokenId=${land.tokenId}&rentalStatus=open&rentalStatus=executed`))?.data?.[0]?.rental;
const told = (periods: { days: number; wei: bigint }[]) => periods.map((p) => `${label(p.days)} at ${formatEther(p.wei)}`).sort().join(", ");
/** The Shop's API offering it for rent at `periods`, or at nothing. */
export const forRentAt = (c: Context, s: StepTools, land: Token, periods: Period[] | null) =>
  s.wait(periods ? "the Shop to offer it for rent" : "the Shop to stop offering it for rent", async () => {
    const now = await rentalOf(c.sites, land);
    if (now === undefined) return undefined;
    if (!periods) return now?.status === "open" ? undefined : true;
    return now?.status === "open" && told(now.periods.map((p) => ({ days: p.maxDays, wei: BigInt(p.pricePerDay) }))) === told(periods.map((p) => ({ days: p.days, wei: parseEther(p.perDay) }))) ? true : undefined;
  }, INDEXED_MS);

/** What `x`, who doesn't own it, sees on its page while it is for rent, and once it isn't. */
export const canRent = (c: Context, x: Person, land: () => Token, periods: Period[]): Step => ({
  name: `${x.name} can rent it, for ${periods.map((p) => `${label(p.days)} at ${p.perDay} MANA a day`).join(" or ")}`, part: "then",
  actor: x.name,
  async run(s) {
    if (c.gas) await forRentAt(c, s, land(), periods);
    await opensLand(c, x, land());
    await opensRent(x, periods);
    return (await choices(x, periods)).join("; ");
  },
});
export const cantRent = (c: Context, x: Person, land: () => Token): Step => ({
  name: `${x.name} can no longer rent it`, part: "then",
  actor: x.name,
  async run(s) {
    if (c.gas) await forRentAt(c, s, land(), null);
    await opensLand(c, x, land());
    await landNotForSale(x);
    if (await x.page.getByTestId("land-rent").isVisible() || await x.page.getByTestId("land-rent-price").isVisible() || await tabOf(x, "Rent").isVisible()) throw new Error("its page still offers to rent it");
  },
});

export const rentalsPermission = (c: Context, x: Person, on: boolean, of: typeof SEPOLIA_LAND | typeof SEPOLIA_ESTATES = SEPOLIA_LAND): Step => ({
  name: `${x.name} ${on ? "lets" : "doesn't let"} the Rentals contract use its ${of === SEPOLIA_LAND ? "LAND" : "Estates"}`, part: "given",
  actor: "Chain",
  run: () => startsWith(c, x, { what: "items", for: SEPOLIA_RENTALS, of }, on),
});
/** The windows see that `x` lets the Rentals contract use its LAND: a run that sends nothing can't give that permission. */
const seePermission = (c: Context, x: Person, of: string = SEPOLIA_LAND) => Promise.all(people(c).map((p) => seesApproval(p, SEPOLIA, { contract: of, owner: x.address, operator: SEPOLIA_RENTALS })));
/** The page sees the count of `r`'s listings that the Rentals contract would have, if it were real. */
export const seesItsCount = (x: Person, r: StagedRental): Promise<void> => {
  const asked = encodeFunctionData({ abi: RENTALS, functionName: "getAssetIndex", args: [r.contractAddress as Hex, BigInt(r.tokenId), r.lessor as Hex] }).toLowerCase();
  return seesOnChain(x, SEPOLIA, (to, data) => (to === SEPOLIA_RENTALS && data.toLowerCase() === asked ? toHex(BigInt(r.nonces[2]!), { size: 32 }) : null));
};

/** `x` has it for rent. `got`: the staged listing, and how the windows are told of another, or of none. */
export const isRentedOut = (c: Context, x: Person, land: () => Token, periods: Period[], got: (show: (r: StagedRental | null) => Promise<void>) => void = () => {}, of: typeof SEPOLIA_LAND | typeof SEPOLIA_ESTATES = SEPOLIA_LAND): Step[] => {
  const name = `${x.name} has it for rent: ${periods.map((p) => `${label(p.days)} at ${p.perDay} MANA a day`).join(", ")}`;
  if (c.gas) {
    return [rentalsPermission(c, x, true, of), {
      name, part: "given",
      actor: x.name,
      asks: [(asked) => rentsOut(land(), periods)(asked)],
      async run(s) {
        await rentsItOut(c, x, land(), periods, s);
        await forRentAt(c, s, land(), periods);
      },
    }];
  }
  return [{
    name, part: "given",
    actor: "Staged",
    async run() {
      let offs: (() => Promise<void>)[] = [];
      const show = async (r: StagedRental | null) => {
        await Promise.all(offs.map((off) => off()));
        offs = r ? await Promise.all(people(c).map((p) => showRental(p.page, r))) : [];
      };
      await show(await stagedRental(c, x, land(), periods));
      await seePermission(c, x, of);
      got(show);
      return "Only this run's windows see it";
    },
  }];
};

export async function rentedUntil(c: Context, land: Token) {
  const [, , end] = await c.chain.readContract({ address: SEPOLIA_RENTALS, abi: RENTALS, functionName: "getRental", args: [land.contract as Hex, BigInt(land.tokenId)] });
  return Number(end) * 1000;
}

/** `to` rents it from its owner, on chain and in the Shop. */
export const rentedAfter = (c: Context, land: () => Token, { from, to, operator, days }: { from: Person; to: Person; operator: () => string; days: number }): Step[] => [
  {
    name: `${to.name} rents it on chain, for ${label(days)}, and ${from.name} is still its owner after that`, part: "then",
    actor: "Chain",
    async run() {
      const token = land();
      const args = [token.contract as Hex, BigInt(token.tokenId)] as const;
      const [[lessor, tenant, end], holder, allowed] = await Promise.all([
        c.chain.readContract({ address: SEPOLIA_RENTALS, abi: RENTALS, functionName: "getRental", args }),
        holderOf(c, token),
        c.chain.readContract({ address: args[0], abi: LANDS, functionName: "updateOperator", args: [args[1]] }),
      ]);
      if (lower(lessor) !== lower(from.address) || lower(tenant) !== lower(to.address)) throw new Error("the Rentals contract names someone else in the rental");
      if (lower(holder) !== SEPOLIA_RENTALS) throw new Error("the Rentals contract doesn't hold the LAND");
      if (lower(allowed) !== lower(operator())) throw new Error("its operator isn't the one on the screen");
      const left = Number(end) * 1000 - Date.now();
      if (left <= (days - 1) * DAY || left > days * DAY + 600_000) throw new Error(`the rental ends in ${duration(left)}, not in ${label(days)}`);
      return `It ends in ${duration(left)}, and its operator is the one on the screen`;
    },
  },
  {
    name: `${from.name} can't sell or transfer it while it is rented`, part: "then",
    actor: from.name,
    async run(s) {
      await s.wait("the Shop to show it as rented", async () => ((await rentalOf(c.sites, land()))?.status === "executed" ? true : undefined), INDEXED_MS);
      return isLocked(c, from, land());
    },
  },
];
/** Its page doesn't let `x`, its owner, sell or transfer it, and says why. */
export async function isLocked(c: Context, x: Person, land: Token): Promise<string> {
  await opensLand(c, x, land);
  // Each is a link while it can be pressed.
  for (const name of ["Transfer", /^(Sell|Edit sale listing)$/]) {
    const button = ownerActions(x).getByRole("button", { name, exact: true, disabled: true });
    await button.waitFor({ timeout: PAGE_MS });
    const why = await button.getAttribute("title");
    if (!why?.startsWith("Locked until the rent has finished")) throw new Error(`“${(await button.innerText()).trim()}” can't be pressed, and says “${why ?? ""}”`);
  }
  return "Both say “Locked until the rent has finished…”";
}

type EndedRental = { contractAddress: string; tokenId: string; startedAt: number | null; rentedDays: number | null };
/** The LANDs of `lessor` whose rental is over and that it hasn't claimed. */
export async function overRentals(sites: string, lessor: string): Promise<Token[]> {
  const found = (await shopApi<{ data?: { results?: EndedRental[] } }>(sites, `rentals-listings?lessor=${lower(lessor)}&status=executed&limit=100`))?.data?.results;
  if (!found) throw new Error("the Shop doesn't say what is rented");
  return found.filter((r) => lower(r.contractAddress) === SEPOLIA_LAND && r.startedAt && r.rentedDays && r.startedAt + r.rentedDays * DAY <= Date.now()).map((r) => ({ contract: SEPOLIA_LAND, tokenId: r.tokenId }));
}
/** The rental of one of `x`'s LANDs is over, and it hasn't claimed it. */
export const wasRented = (c: Context, x: Person, by: Person, got: (t: Token) => void): Step => ({
  name: `${by.name} rented ${x.name}'s LAND for a day, and that day is over`, part: "given",
  actor: c.gas ? "Chain" : "Staged",
  async run() {
    if (!c.gas) {
      const land = await idleToken(c.sites, SEPOLIA_LAND, x.address);
      if (!land) throw new Error(`${x.name} holds none`);
      const rental = await stagedRental(c, x, land, [{ days: 1, perDay: "1" }], { rented: { by, ago: 2 * DAY } });
      await Promise.all([seePermission(c, x), ...people(c).map((p) => showRental(p.page, rental))]);
      got(land);
      return `It is ${named(land)}. Only this run's windows see the rental`;
    }
    const [land] = await overRentals(c.sites, x.address);
    if (!land) throw new Error("no rental of its LANDs is over");
    if (lower(await holderOf(c, land)) !== SEPOLIA_RENTALS) throw new Error(`the Rentals contract no longer holds ${named(land)}`);
    got(land);
    return `It is ${named(land)}, which the Rentals contract still holds`;
  },
});
