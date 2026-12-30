// LAND and Estates, which live on Sepolia: what their use cases start from, what a person does on their pages, and what must
// be so after it. Nothing is relayed there, so each wallet pays the gas of all it does.
import type { Locator } from "playwright-core";
import { encodeFunctionData, erc721Abi, formatEther, parseAbi, parseEther, toHex, type Hex } from "viem";
import { startsWith } from "./case.mts";
import { named } from "./chain.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import type { StepTools } from "./evidence.mts";
import { holds, people, type Pages } from "./given.mts";
import { SEPOLIA } from "./places.mts";
import { duration } from "./report.mts";
import { INDEXED_MS, landNotForSale, listedAt, lower, PAGE_MS, type Context, type Person, type Step } from "./scenarios.mts";
import { appears, finishWith, idleToken, listToken, ready, sendOffer, shopApi, text, tokenUrl, type Token } from "./shop.mts";
import { seesApproval, seesOnChain } from "./stage.mts";
import { showRental, stagedRental, type StagedRental } from "./staged.mts";
import { rentsOut, type Period } from "./stops.mts";

const RENTALS = parseAbi([
  "function getRental(address _contractAddress, uint256 _tokenId) view returns (address lessor, address tenant, uint256 endDate)",
  "function getAssetIndex(address _contractAddress, uint256 _tokenId, address _signer) view returns (uint256)",
]);
export const ESTATES = parseAbi(["function getEstateSize(uint256 _estateId) view returns (uint256)", "function getFingerprintV2(uint256 _estateId) view returns (bytes32)"]);
const LANDS = parseAbi(["function updateOperator(uint256 _assetId) view returns (address)"]);

const DAY = 86_400_000;
export const holderOf = (c: Context, t: Token) => c.chain.readContract({ address: t.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(t.tokenId)] });
export const ownsLand = (c: Context, x: Person, got: (t: Token) => void) => holds(c, x, got, { contract: SEPOLIA_LAND, called: "a LAND" });
export const ownsEstate = (c: Context, x: Person, got: (t: Token) => void) => holds(c, x, got, { contract: SEPOLIA_ESTATES, called: "an Estate" });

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

/** One part of the page where its owner manages a LAND, by its title. */
const part = (x: Person, title: string | RegExp): Locator => x.page.getByRole("region", { name: title });
const pressed = (within: Locator, name: string | RegExp) => within.getByRole("button", { name, disabled: false }).or(within.getByRole("link", { name })).first();
/** Opens that page, and presses `button` in one of its parts. */
export async function manages(c: Context, x: Person, land: Token, title: string | RegExp, button: string, s: StepTools): Promise<void> {
  await x.page.goto(`${tokenUrl(c.sites, land)}/manage`);
  const go = pressed(part(x, title), button);
  await go.waitFor({ timeout: PAGE_MS });
  await s.shot("the page where its owner manages it");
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
  await buy.click();
  await finishWith(x.page, s, { what: "the purchase", done: dialog.getByTestId("order-complete"), failed: dialog.getByTestId("buy-error") });
}

export async function offersOnLand(c: Context, x: Person, land: Token, price: string, s: StepTools): Promise<void> {
  await opensLand(c, x, land);
  const offer = x.page.getByTestId("land-sale-box").getByTestId("make-offer");
  await offer.waitFor({ timeout: PAGE_MS });
  await s.shot("the LAND's page");
  await offer.click();
  await sendOffer(x.page, price, s);
}

const onLand = (of: string): Pages => ({
  at: SEPOLIA,
  of,
  async list(c, x, t, price, s) {
    await manages(c, x, t, "Sell", "List for sale", s);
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
async function fillsRental(x: Person, periods: Period[], button: string, s: StepTools): Promise<void> {
  const form = rentForm(x);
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
/** Lists a LAND for rent from its manage page: the authorization when it is asked for, the form, and the signature. */
export async function rentsItOut(c: Context, x: Person, land: Token, periods: Period[], s: StepTools): Promise<void> {
  await manages(c, x, land, "Rent", "List for rent", s);
  await fillsNewRental(x, periods, s);
}
/** Lists for rent again a LAND whose rental is over and that wasn't claimed. */
export async function rentsItOutAgain(c: Context, x: Person, land: Token, periods: Period[], s: StepTools): Promise<void> {
  await manages(c, x, land, /^Rent/, "List for rent again", s);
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
  await manages(c, x, land, "Renting", "Edit listing", s);
  await appears(x.page, s, rentForm(x).getByLabel(/^Price per day/));
  await fillsRental(x, periods, "Update listing", s);
  await finishWith(x.page, s, { what: "changing the rental", done: isForRent(x), failed: rentForm(x).getByRole("alert"), next: ready(rentForm(x), /^(Confirm transaction|Sign message)$/) });
}
const rentalTx = (x: Person) => x.page.getByTestId("shop-land-rental-tx");
export async function stopsRentingOut(c: Context, x: Person, land: Token, s: StepTools): Promise<void> {
  await manages(c, x, land, "Renting", "Edit listing", s);
  await appears(x.page, s, ready(rentForm(x), "Remove listing"));
  await s.shot("the rental, before removing it");
  await ready(rentForm(x), "Remove listing").click();
  await finishWith(x.page, s, { what: "removing the rental", done: x.page.getByText("The rental listing was removed."), failed: rentalTx(x).getByRole("alert"), next: ready(rentalTx(x), "Remove listing") });
}
export async function claimsLand(c: Context, x: Person, land: Token, s: StepTools): Promise<void> {
  await manages(c, x, land, /^Rent/, "Claim Parcel", s);
  await finishWith(x.page, s, { what: "claiming it", done: x.page.getByText(/ is back in your wallet\.$/), failed: rentalTx(x).getByRole("alert"), next: ready(rentalTx(x), "Claim Parcel") });
}

const periodsOf = (x: Person) => x.page.getByTestId("land-sale-box").getByRole("combobox").or(x.page.getByTestId("land-sale-box").getByRole("button", { name: /period/i })).first();
/** Presses Rent on a LAND's page, for `days`. */
export async function picksPeriod(c: Context, x: Person, land: Token, days: number, s: StepTools): Promise<void> {
  await opensLand(c, x, land);
  const rent = x.page.getByTestId("land-rent");
  await rent.waitFor({ timeout: PAGE_MS });
  await periodsOf(x).click();
  await s.shot("the periods to choose from");
  await x.page.getByRole("option", { name: new RegExp(`^${days} days`) }).click();
  await s.shot("the LAND for rent, with a period");
  await rent.click();
}
export async function opensRental(c: Context, x: Person, land: Token, days: number, s: StepTools): Promise<void> {
  await picksPeriod(c, x, land, days, s);
  await rentButton(x).waitFor({ timeout: PAGE_MS });
}
const rentPage = (x: Person) => x.page.getByTestId("land-rent-page");
export const rentButton = (x: Person) => rentPage(x).getByRole("button", { name: "Rent", exact: true });
/** From the open rental, up to the press that pays for it. `operator`: who may build on it, if it isn't `x`. */
export async function reviewsRental(x: Person, total: string, s: StepTools, operator?: string): Promise<void> {
  await rentButton(x).click();
  await rentPage(x).getByLabel("Price (MANA)").fill(total);
  if (operator) {
    await rentPage(x).getByRole("checkbox", { name: "I will be the operator of this LAND" }).click();
    await rentPage(x).getByLabel("Operator address").fill(operator);
  }
  await ready(rentPage(x), "Confirm").waitFor({ timeout: PAGE_MS });
  await s.shot("the rental, before confirming it");
}
export async function paysRental(x: Person, s: StepTools): Promise<void> {
  await ready(rentPage(x), "Confirm").click();
  await finishWith(x.page, s, { what: "the rental", done: x.page.getByRole("heading", { name: "LAND rented" }), failed: rentPage(x).getByRole("alert") });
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
    await forRentAt(c, s, land(), periods);
    await opensLand(c, x, land());
    await periodsOf(x).click();
    const options = x.page.getByRole("option");
    await options.first().waitFor({ timeout: PAGE_MS });
    const shown = (await options.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
    const wanted = periods.map((p) => new RegExp(`^${p.days} days .*· ${Number(p.perDay) * p.days} MANA$`));
    if (shown.length !== periods.length || !wanted.every((w) => shown.some((t) => w.test(t)))) throw new Error(`the page offers ${shown.join("; ")}`);
    return shown.join("; ");
  },
});
export const cantRent = (c: Context, x: Person, land: () => Token): Step => ({
  name: `${x.name} can no longer rent it`, part: "then",
  actor: x.name,
  async run(s) {
    await forRentAt(c, s, land(), null);
    await opensLand(c, x, land());
    await landNotForSale(x);
    if (await x.page.getByTestId("land-rent").isVisible()) throw new Error("its page still offers to rent it");
  },
});

export const rentalsPermission = (c: Context, x: Person, on: boolean, of: typeof SEPOLIA_LAND | typeof SEPOLIA_ESTATES = SEPOLIA_LAND): Step => ({
  name: `${x.name} ${on ? "lets" : "doesn't let"} the Rentals contract use its ${of === SEPOLIA_LAND ? "LAND" : "Estates"}`, part: "given",
  actor: "Chain",
  run: () => startsWith(c, x, { what: "items", for: SEPOLIA_RENTALS, of }, on),
});
/** The windows see that `x` lets the Rentals contract use its LAND: a run that sends nothing can't give that permission. */
const seePermission = (c: Context, x: Person) => Promise.all(people(c).map((p) => seesApproval(p, SEPOLIA, { contract: SEPOLIA_LAND, owner: x.address, operator: SEPOLIA_RENTALS })));
/** The page sees the count of `r`'s listings that the Rentals contract would have, if it were real. */
export const seesItsCount = (x: Person, r: StagedRental): Promise<void> => {
  const asked = encodeFunctionData({ abi: RENTALS, functionName: "getAssetIndex", args: [r.contractAddress as Hex, BigInt(r.tokenId), r.lessor as Hex] }).toLowerCase();
  return seesOnChain(x, SEPOLIA, (to, data) => (to === SEPOLIA_RENTALS && data.toLowerCase() === asked ? toHex(BigInt(r.nonces[2]!), { size: 32 }) : null));
};

/** `x` has it for rent. `got`: the staged listing, and how the windows are told of another, or of none. */
export const isRentedOut = (c: Context, x: Person, land: () => Token, periods: Period[], got: (show: (r: StagedRental | null) => Promise<void>) => void = () => {}): Step[] => {
  const name = `${x.name} has it for rent: ${periods.map((p) => `${label(p.days)} at ${p.perDay} MANA a day`).join(", ")}`;
  if (c.gas) {
    return [rentalsPermission(c, x, true), {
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
      await seePermission(c, x);
      got(show);
      return "Only this run's windows see it";
    },
  }];
};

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
        c.chain.readContract({ address: SEPOLIA_LAND, abi: LANDS, functionName: "updateOperator", args: [args[1]] }),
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
/** The page where `x` manages it doesn't let it sell or transfer it, and says why. */
export async function isLocked(c: Context, x: Person, land: Token): Promise<string> {
  await x.page.goto(`${tokenUrl(c.sites, land)}/manage`);
  const title = x.page.getByRole("heading", { level: 1 });
  await title.waitFor({ timeout: PAGE_MS });
  // Each is a link while it can be pressed.
  for (const name of ["Transfer", /^(List for sale|Edit listing)$/]) {
    const button = x.page.getByRole("button", { name, exact: true, disabled: true });
    await button.waitFor({ timeout: PAGE_MS });
    const why = await button.getAttribute("title");
    if (!why?.startsWith("Locked until the rent has finished")) throw new Error(`“${(await button.innerText()).trim()}” can't be pressed, and says “${why ?? ""}”`);
  }
  return "Both say “Locked until the rent has finished…”";
}

type EndedRental = { tokenId: string; startedAt: number | null; rentedDays: number | null };
/** The LANDs of `lessor` whose rental is over and that it hasn't claimed. */
export async function overRentals(sites: string, lessor: string): Promise<Token[]> {
  const found = (await shopApi<{ data?: { results?: EndedRental[] } }>(sites, `rentals-listings?lessor=${lower(lessor)}&status=executed&limit=100`))?.data?.results;
  if (!found) throw new Error("the Shop doesn't say what is rented");
  return found.filter((r) => r.startedAt && r.rentedDays && r.startedAt + r.rentedDays * DAY <= Date.now()).map((r) => ({ contract: SEPOLIA_LAND, tokenId: r.tokenId }));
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
