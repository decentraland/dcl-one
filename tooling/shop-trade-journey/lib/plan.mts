// What a run with `--spend-gas` would send and sign, worked out before it: each transaction, who sends it and who pays for it,
// each signature and what it lets others do, and what it would cost at a price of gas. It sends nothing: it reads the
// wallets' balances, tokens and permissions once, and follows them from one use case to the next.
import { formatEther, parseEther } from "viem";
import { planTopUps, TWO_OF_EACH, type Funds } from "./funding.mts";
import { tradesMasks } from "./masks.mts";
import { newCards } from "./new-cards.mts";
import { holdExpiry, worldLimits, type WorldBuy } from "./world-limits.mts";
import { NAME_LISTINGS } from "./case.mts";
import { paymentGas } from "./email-budget.mts";
import { PREPARE, type HatsState } from "./creator.mts";
import { networkOf } from "./levels.mts";
import type { Place } from "./places.mts";
import type { Scenario } from "./scenarios.mts";

import { cancelledLocal, creditListings, matrix, signsPurchase } from "./listing-states.mts";

type Who = "A" | "B";
const MAKER = "the creator";
type Funded = Who | typeof MAKER;
/** The gas of each kind of call, usual and high, and whether the usual was read from receipts of these runs. */
const GAS = {
  "send POL": [21_000, 21_000, true], "send MANA": [48_600, 66_600, true],
  "relayed: allow MANA": [82_700, 100_700, true], "relayed: allow items": [94_500, 120_000, true], "relayed: disallow": [60_400, 72_600, true],
  "relayed: buy new": [380_600, 416_500, true], "relayed: buy two new": [597_000, 640_000, false], "relayed: buy a listed new item": [480_000, 560_000, false],
  "relayed: buy a token": [457_000, 489_000, true], "relayed: cancel": [95_300, 120_000, true], "relayed: transfer": [174_000, 185_000, true],
  "buy new": [349_700, 420_000, true], "buy two new": [565_000, 620_000, false], "take a listing or an offer": [424_400, 434_200, true],
  "relayed: pay with Credits": [677_000, 780_000, true], "relayed: pay for two with Credits": [893_000, 1_000_000, false], "pay with Credits": [480_000, 580_000, false],
  "allow MANA": [46_000, 60_000, false], "allow items": [47_000, 60_000, false], "disallow": [30_000, 50_000, false], "cancel": [72_000, 100_000, false], "transfer": [158_000, 185_000, true],
  "take a LAND's listing or offer": [650_000, Number(paymentGas("accept")), false], "transfer a LAND": [130_000, 220_000, false],
  "rent": [1_085_000, Number(paymentGas("acceptListing")), false], "take a rental down": [39_000, 180_000, false], "claim": [230_000, 480_000, false],
  "register a NAME": [280_000, 450_000, false],
  "relayed: open sales": [110_000, 160_000, false], "close sales": [45_000, 80_000, false], "relayed: issue": [180_000, 260_000, false], "end a discount": [70_000, 110_000, false],
} as const satisfies Record<string, readonly [number, number, boolean]>;
type Gas = keyof typeof GAS;
/** The high figure: a first permission or a cancellation often takes it, and a forecast must not fall short. */
export const gasUnits = (action: "allow MANA" | "allow items" | "disallow" | "buy new" | "buy two new" | "buy a token" | "cancel" | "transfer" | "pay with Credits" | "pay for two with Credits") =>
  GAS[`relayed: ${action}`][1];

/** `part`: what it is for. `spare`: sent only when the relay refuses the one before it. */
export type Sent = { part: "top-up" | "setup" | "use case" | "cleanup"; by: string; paidBy: string; does: string; gas: Gas; spare?: true; gives?: { to: Funded; gas?: number; mana?: number } };
export type Signed = { by: string; what: string; lets: string };
export type Moved = { from: string; to: string; mana: number };
export type Entry = { id: string; title: string; on: Place["name"]; sends: Sent[]; signs: Signed[]; moves: Moved[]; cancels: string[]; stays: string[]; cant?: string; notCounted?: string };
/** A price of gas, and whether each call takes what it usually does or the most it has. */
export type Price = { gwei: number; how: "usual" | "high" };

/** What each contract can be allowed: the Collection Store and Marketplace V3 to take MANA, the marketplace to move the
 * collection's items or the LANDs, and Rentals to take MANA and to hold LANDs. */
type Allowed = "store" | "market" | "items" | "masks" | "sellsEstates" | "sellsNames" | "rentals" | "holds" | "holdsEstates" | "names";
/** Those that are for tokens, and not for MANA. */
const FOR_TOKENS: readonly Allowed[] = ["items", "masks", "sellsEstates", "sellsNames", "holds", "holdsEstates"];
const CALLED: Record<Allowed, string> = {
  store: "the Collection Store take its MANA", market: "the marketplace take its MANA", items: "the marketplace sell its items",
  rentals: "the Rentals contract take its MANA", holds: "the Rentals contract hold its LANDs",
  masks: "the marketplace move any of its masks until revoked",
  sellsNames: "the marketplace move its NAMEs",
  holdsEstates: "the Rentals contract hold its Estates", sellsEstates: "the marketplace sell its Estates", names: "the contract that sells NAMEs take its MANA",
};
/** One wallet on one testnet: its coins, how many tokens it could sell, and what it allows, or allows only up to an amount.
 * `estates`: how many Estates it could sell, when some use case starts from one. `others`: how many other permissions it has on. `ended`: its LANDs whose rental is over, still with the Rentals contract. */
export type Wallet = { raw?: Funds; gas: number; mana: number; tokens: number; masks?: number; estates?: number; allows: Partial<Record<Allowed, Allows>>; others?: number; ended?: number };
export type Allows = boolean | "partly";
/** What it takes to leave a permission so. Sepolia's MANA takes another amount only once none is allowed. */
const toLeave = (on: Place["name"], what: Allowed, was: Allows, is: Allows): { does: string; gas: Gas }[] => {
  const stop = { does: `Stops letting ${CALLED[what]}`, gas: "disallow" } as const;
  if (was === is) return [];
  if (!is) return [stop];
  return [...(was && on === "Sepolia" ? [stop] : []), { does: `Lets ${CALLED[what]}`, gas: FOR_TOKENS.includes(what) ? "allow items" : "allow MANA" }];
};
type Wallets = Record<Who, Wallet> & { [MAKER]?: Wallet };
export type Start = Record<Place["name"], Wallets>;

// A single wei can put a wallet below half the target.
function balance(w: Wallet): Funds {
  return w.raw ?? { gas: parseEther(w.gas.toFixed(12)), mana: parseEther(w.mana.toFixed(12)) };
}
function change(w: Wallet, coin: keyof Funds, amount: bigint) {
  const value = balance(w)[coin] + amount;
  if (w.raw) w.raw[coin] = value;
  w[coin] = Number(formatEther(value));
}

/** The price that all of it is for, in MANA. */
export const PRICE = "1";
const STORE_FEE = "the item's creator and the Shop's fee";
/** The marketplace keeps 2.5% of a sale between accounts. */
const FEE = 0.025;
const round = (n: number, digits = 6) => Number(n.toFixed(digits));
const other = (x: Who): Who => (x === "A" ? "B" : "A");
const ONCE = "It works once.";

/** What keeps a use case from running, found as it is followed. */
class Cant extends Error {}
/** The same for one that a run wouldn't even start, as it waits for something. */
class Waits extends Cant {}

class Pages {
  readonly entry: Entry;
  readonly #at: Wallets;
  readonly #price: Price;
  #open: { by: Who; what: string }[] = [];
  constructor(entry: Entry, at: Wallets, price: Price) {
    [this.entry, this.#at, this.#price] = [entry, at, price];
  }
  send(part: Sent["part"], by: string, does: string, gas: Gas, { paidBy = by, spare = false, gives }: { paidBy?: string; spare?: boolean; gives?: Sent["gives"] } = {}) {
    const sent: Sent = { part, by, paidBy, does, gas, ...(spare ? { spare: true } : {}), ...(gives ? { gives } : {}) };
    this.entry.sends.push(sent);
    const payer = paidBy === "A" || paidBy === "B" || paidBy === MAKER ? this.#at[paidBy] : undefined;
    if (payer && (!spare || this.#price.how === "high")) {
      const units = GAS[gas][this.#price.how === "usual" ? 0 : 1];
      change(payer, "gas", -BigInt(units) * BigInt(Math.round(this.#price.gwei * 1e9)));
    }
  }
  sign(by: string, what: string, lets: string) {
    this.entry.signs.push({ by, what, lets });
  }
  /** A signature that the relay sends and pays for. `or`: what the wallet sends by itself if the relay refuses it. */
  relayed(by: string, does: string, gas: Gas, lets: string, or?: Gas) {
    this.sign(by, `${does}, through the relay`, lets);
    this.send("use case", by, does, gas, { paidBy: "the relay" });
    if (or) this.send("use case", by, `${does}, if the relay refuses it`, or, { spare: true });
  }
  /** The relay is a stand-in that refuses, so the wallet pays. */
  refused(by: Who, does: string, gas: Gas, lets: string) {
    this.sign(by, `${does}, for a relay that is a stand-in`, lets);
    this.send("use case", by, does, gas);
  }
  /** The harness leaves a permission as the case needs it, from the wallet and with no page. */
  given(x: Who, what: Allowed, on: boolean) {
    const { allows } = this.#at[x];
    for (const { does, gas } of toLeave(this.entry.on, what, allows[what] ?? false, on)) this.send("setup", x, does, gas);
    allows[what] = on;
  }
  allows(x: Who, what: Allowed, { relay = true, exactly = "" } = {}) {
    const does = `Lets ${CALLED[what]}`;
    const items = FOR_TOKENS.includes(what);
    const lets = `${items ? "Only with what this wallet signs, for any token of the collection" : exactly ? `Up to ${exactly} test MANA` : "Any amount of test MANA"}, until it is turned off. The run puts it back at the end.`;
    if (relay) this.relayed(x, does, items ? "relayed: allow items" : "relayed: allow MANA", lets);
    else this.send("use case", x, exactly ? `${does}, ${exactly} at most` : does, items ? "allow items" : "allow MANA");
    // An exact amount is used up by the payment that follows.
    this.#at[x].allows[what] = !exactly;
  }
  /** One who can't spare the transaction that takes a partial permission away. */
  notPartly(x: Who, what: Allowed) {
    if (this.#at[x].allows[what] === "partly") throw new Waits(`${x} only partly lets ${CALLED[what]}`);
  }
  /** Every permission it has besides those three is turned off first. */
  noOthers(x: Who) {
    for (let n = 1; n <= (this.#at[x].others ?? 0); n++) this.send("setup", x, `Turns off another permission it has (${n})`, "disallow");
    this.#at[x].others = 0;
  }
  allowsLess(x: Who) {
    // Sepolia's MANA takes another amount only once none is allowed.
    if (this.#at[x].allows.market) this.send("setup", x, `Stops letting ${CALLED.market}`, "disallow");
    this.send("setup", x, `Lets ${CALLED.market}, 0.5 at most`, "allow MANA");
    this.send("use case", x, `Stops letting ${CALLED.market}`, "disallow");
    this.#at[x].allows.market = false;
  }
  stops(x: Who, what: Allowed) {
    const does = `Stops letting ${CALLED[what]}`;
    if (this.entry.on === "Sepolia") this.send("use case", x, does, "disallow");
    else this.relayed(x, does, "relayed: disallow", "Nothing: it turns a permission off.");
    this.#at[x].allows[what] = false;
  }
  has(x: Who, what: "tokens" | "estates" = "tokens") {
    const called = what === "tokens" ? "a token" : "an Estate";
    if ((this.#at[x][what] ?? 0) > 0) return;
    if ((this.#at[other(x)][what] ?? 0) < 1) throw new Cant(`${x} needs ${called}, and neither wallet has one left`);
    this.send("setup", other(x), `Gives ${x} ${called}, since it has none left`, this.entry.on === "Amoy" ? "transfer" : "transfer a LAND");
    this.gives(other(x), what);
  }
  mask() {
    if (this.#at.B.allows.market) throw new Waits("B already lets the marketplace spend MANA on Ethereum");
    if (this.#at.A.masks === 0) throw new Waits("A has no free mask left");
  }
  resaleProceeds() {
    this.pays("B", "A", 1 - FEE);
    this.pays("B", "the marketplace's fee", FEE);
    change(this.#at.A, "mana", parseEther(String(1 - FEE)));
  }
  givesMask(sale: boolean) {
    if (this.#at.A.masks !== undefined) this.#at.A.masks--;
    if (sale) this.resaleProceeds();
    this.entry.stays.push(sale ? "B keeps the purchased mask. A receives 0.975 MANA and the contract takes 0.025 MANA." : "B keeps the transferred mask.");
  }
  /** A has a LAND whose rental is over. */
  wasRented() {
    if (!this.#at.A.ended) throw new Waits("it waits for a LAND of A whose rental is over, and there is none left");
  }
  claims() {
    this.wasRented();
    this.send("use case", "A", "Claims its LAND back", "claim");
    this.#at.A.ended!--;
    this.#at.A.tokens++;
  }
  gives(x: Who, what: "tokens" | "estates" = "tokens") {
    this.#at[x][what] = (this.#at[x][what] ?? 0) - 1;
    this.#at[other(x)][what] = (this.#at[other(x)][what] ?? 0) + 1;
  }
  pays(from: Who, to: string, mana: number) {
    this.entry.moves.push({ from, to, mana });
    change(this.#at[from], "mana", -parseEther(String(mana)));
  }
  /** `x`'s token goes to the other one, who pays for it. */
  sold(x: Who, mana = 1, what: "tokens" | "estates" = "tokens") {
    const kept = round(mana * (1 - FEE));
    this.pays(other(x), x, kept);
    this.pays(other(x), "the marketplace's fee and the creator's", round(mana - kept));
    change(this.#at[x], "mana", parseEther(String(kept)));
    this.gives(x, what);
    this.closed(x);
    this.closed(other(x));
  }
  opened(by: Who, what: string) {
    this.#open.push({ by, what });
  }
  /** What `x` had open is used up or cancelled. */
  closed(x: Who) {
    this.#open = this.#open.filter((o) => o.by !== x);
  }
  lists(x: Who, price = "1", what: "tokens" | "estates" = "tokens") {
    this.has(x, what);
    this.sign(x, `A listing at ${price} MANA`, `Anyone may buy that token for ${price} test MANA, for 30 days or until it is taken down.`);
    this.opened(x, "its listing");
  }
  offers(x: Who, price = "1") {
    this.has(other(x));
    this.given(x, "market", true);
    this.offersOnly(x, price);
  }
  offersOnly(x: Who, price = "1") {
    this.sign(x, `An offer of ${price} MANA`, `The token's owner may take ${price} test MANA for it, for 30 days or until it is cancelled.`);
    this.opened(x, "its offer");
  }
  cancels(x: Who, { what = "its listing", relay = true } = {}) {
    const lets = "Nothing: it cancels that one.";
    if (this.entry.on === "Sepolia") this.send("use case", x, `Cancels ${what}`, "cancel");
    else if (relay) this.relayed(x, `Cancels ${what}`, "relayed: cancel", lets);
    else this.refused(x, `Cancels ${what}`, "cancel", lets);
    this.closed(x);
  }
  tidies() {
    for (const { by, what } of this.#open) {
      this.send("cleanup", by, `Cancels ${what}`, what.includes("rental") ? "take a rental down" : "cancel");
      this.entry.cancels.push(`${by} cancels ${what}`);
    }
  }
  // What several use cases do.
  buysNew(x: Who, { count = 1, amount, relay = true, or = false, listed = false, elsewhere = false }: { count?: number; amount?: number; relay?: boolean; or?: boolean; listed?: boolean; elsewhere?: boolean } = {}) {
    const total = amount ?? count;
    const what = `${count === 1 ? "a new item" : `${count} new items`}${listed ? " that its creator listed" : ""} for ${total} MANA`;
    const lets = `Takes ${total} test MANA. ${ONCE}`;
    if (!relay) this.refused(x, `Buys ${what}`, "buy new", lets);
    else this.relayed(x, `Buys ${what}`, listed ? "relayed: buy a listed new item" : count === 1 ? "relayed: buy new" : "relayed: buy two new", lets, or ? (listed ? "take a listing or an offer" : count === 1 ? "buy new" : "buy two new") : undefined);
    this.pays(x, STORE_FEE, total);
    // Only those of the run's collection can be sold in a later one.
    if (!elsewhere && !listed) this.#at[x].tokens += count;
  }
  /** The Credits come from the site's mock card, at no charge. */
  buysWithCredits(x: Who, { count = 1, relay = true, sure = true } = {}) {
    const [does, lets] = [`Buys ${count === 1 ? "a new item" : `${count} new items`} with Credits`, `Takes Credits that cost nothing. ${ONCE}`];
    if (relay) this.relayed(x, does, count === 1 ? "relayed: pay with Credits" : "relayed: pay for two with Credits", lets);
    else this.refused(x, does, "pay with Credits", lets);
    if (sure) this.#at[x].tokens += count;
  }
  buysToken(x: Who, { or = false } = {}) {
    this.relayed(x, `Buys ${other(x)}'s token for 1 MANA`, "relayed: buy a token", `Takes 1 test MANA. ${ONCE}`, or ? "take a listing or an offer" : undefined);
    this.sold(other(x));
  }
  /** On Sepolia: the wallet allows that amount and no more, and then buys. */
  buysLand(x: Who) {
    this.allows(x, "market", { relay: false, exactly: "1 MANA" });
    this.send("use case", x, `Buys ${other(x)}'s LAND for 1 MANA`, "take a LAND's listing or offer");
    this.sold(other(x));
  }
  rental(terms = "1 day at 1 MANA, or 7 days at 1 MANA a day", of = "LAND") {
    this.sign("A", `A rental listing of its ${of}: ${terms}`, `Anyone may rent that ${of} on those terms, for 30 days or until it is taken down.`);
    this.opened("A", "its rental listing");
  }
  forRent(what: "tokens" | "estates" = "tokens") {
    this.has("A", what);
    this.given("A", what === "tokens" ? "holds" : "holdsEstates", true);
    this.rental(undefined, what === "tokens" ? "LAND" : "Estate");
  }
  endsRental() {
    this.send("use case", "A", "Takes its rental listing down", "take a rental down");
    this.closed("A");
  }
  rented(what: "tokens" | "estates" = "tokens", claimBack = false) {
    const called = what === "tokens" ? "LAND" : "Estate";
    this.forRent(what);
    this.given("B", "rentals", false);
    this.allows("B", "rentals", { relay: false, exactly: "1 MANA" });
    this.send("use case", "B", `Rents A's ${called} for a day`, "rent");
    // What A gets isn't counted, so a plan may bring A up once more than it takes.
    this.pays("B", "A, less the Rentals contract's fee", 1);
    this.closed("A");
    if (claimBack) {
      this.send("use case", "A", "Claims its LAND back", "claim");
      return;
    }
    this.#at.A[what] = (this.#at.A[what] ?? 0) - 1;
    this.entry.stays.push(`The ${called}, with the Rentals contract, for the day that was paid. A claims it back after that.`);
  }
  /** The wallet's spare MANA, but half of what it offered. */
  spends(x: Who) {
    const mana = round(this.#at[x].mana - 0.5);
    this.send("setup", x, `Sends ${other(x)} its MANA, but half of what it offered`, "send MANA");
    this.send("cleanup", other(x), `Sends ${x} its MANA back`, "send MANA");
    this.entry.moves.push({ from: x, to: other(x), mana }, { from: other(x), to: x, mana });
  }
}

// A run looks for a token before it touches a permission, so with none left it sends nothing.
const sale = (seller: Who, first: boolean, or = false) => (p: Pages) => {
  p.has(seller);
  p.given(seller, "items", true);
  p.lists(seller);
  p.given(other(seller), "market", !first);
  if (first) p.allows(other(seller), "market");
  p.buysToken(other(seller), { or });
};
const newFor = (x: Who, buys: (p: Pages) => void) => (p: Pages) => {
  p.given(x, "store", true);
  buys(p);
};
const firstNew = (count: number, or: boolean) => (p: Pages) => {
  p.given("B", "store", false);
  p.allows("B", "store");
  p.buysNew("B", { count, or });
};
const listedBy = (x: Who, then: (p: Pages) => void = () => {}, price?: string) => (p: Pages) => {
  p.has(x);
  p.given(x, "items", true);
  p.lists(x, price);
  then(p);
};
const offeredBy = (x: Who, then: (p: Pages) => void = () => {}) => (p: Pages) => {
  p.offers(x);
  then(p);
};

/** `names`: how many items it puts on sale, each until the run cancels it. */
const makerLists = (p: Pages, names: string[]) => {
  for (const name of names) p.sign(MAKER, `A listing of ${name}`, "Anyone may buy every copy left of that item at that price, until it is taken down.");
};
const makerCancels = (p: Pages, count = 1) => {
  for (let n = 0; n < count; n++) {
    p.send("cleanup", MAKER, "Cancels its listing", "cancel");
    p.entry.cancels.push(`${MAKER} cancels its listing`);
  }
};
const opensAndCloses = (p: Pages) => p.relayed(MAKER, "Lets the marketplace sell its collection's new items", "relayed: open sales", `The marketplace may sell them, for the listings that the creator signs. ${ONCE}`);
const discounts = (p: Pages) => p.sign(MAKER, "A discount of 20% for a day", "Anyone may buy its listed items for 20% less, until it ends.");

const registerName = (p: Pages) => {
  p.given("A", "names", false);
  p.allows("A", "names", { relay: false, exactly: "100 MANA" });
  p.send("use case", "A", "Registers a new NAME for 100 MANA", "register a NAME");
  p.pays("A", "the contract that sells NAMEs", 100);
};

/** What each use case sends, in the order that it does. */
const emailBid = (p: Pages, cleanup = true) => {
  p.send("use case", "email account", "Allows the marketplace 1 MANA if needed", "allow MANA");
  p.sign("email account", "An offer of 1 MANA", "The token owner can take 1 MANA until cancellation or expiry.");
  if (cleanup) p.send("cleanup", "email account", "Cancels its offer", "cancel");
};

const emailBuys = (p: Pages, renew: boolean) => {
  if (renew) emailBid(p, false);
  p.given("B", "items", true);
  p.sign("B", "Lists its own free LAND at 1 MANA", "The buyer may take it for 1 MANA until cancellation or expiry.");
  if (!renew) p.send("use case", "email account", "Authorizes exactly 1 MANA if needed", "allow MANA");
  p.send("use case", "email account", "Buys B's LAND", "take a LAND's listing or offer");
  p.entry.moves.push({ from: "email account", to: "B and the marketplace", mana: 1 });
  p.entry.stays.push("B cancels its listing if the LAND wasn't bought, and pays the gas. If that fails, anyone can buy it for 1 MANA until it expires.");
  p.entry.stays.push("The marketplace keeps B's permission to sell its LAND.");
  if (renew) {
    p.send("use case", "email account", "Authorizes its open offer again", "allow MANA");
    p.send("cleanup", "email account", "Cancels its offer", "cancel");
  }
  p.entry.stays.push("The account keeps the LAND for UC-31c. The marketplace retains permission for " + (renew ? "1 MANA." : "0 MANA."));
};
const emailLists = (p: Pages, prices: number[]) => {
  p.send("use case", "email account", "Authorizes LAND sales if needed", "allow items");
  for (const price of prices) {
    p.sign("email account", "Lists the selected LAND", `It can be bought for ${price} MANA until removal or expiry.`);
    p.send("use case", "email account", "Removes the listing", "cancel");
  }
  p.entry.stays.push("The marketplace may still move LAND for sales the email account signs.");
};

const emailRentsOut = (p: Pages) => {
  p.send("use case", "email account", "Authorizes the Rentals contract for LAND if needed", "allow items");
  p.sign("email account", "Lists its selected LAND for rent", "Anyone may rent it for one or seven days at 1 MANA a day until removal or expiry.");
  p.send("cleanup", "email account", "Takes down the rental listing", "take a rental down");
  p.entry.stays.push("The Rentals contract may still hold LAND for rentals the account signs.");
};

const localBid = (p: Pages) => {
  p.given("B", "market", true);
  p.offersOnly("B");
  p.cancels("B", { what: "its offer" });
};
const afterCancellation = (primary: boolean) => (p: Pages) => {
  p.send("use case", "A", "Cancels the seeded listing on local Amoy", "cancel");
  p.relayed("B", "Only if asked, attempts the cancelled purchase for 1 MANA on local Amoy",
    primary ? "relayed: buy a listed new item" : "relayed: buy a token", "A single attempt to take the cancelled listing");
};
const LOCAL_SENDS: Record<string, (p: Pages) => void> = {
  "UC-01p": p => p.buysNew("A"),
  "UC-01q": p => { p.buysNew("A"); p.buysNew("A"); },
  "UC-07o": p => p.buysNew("A", { count: 2 }),
  "UC-12w": p => {
    p.relayed("B", "Grants an unlimited permission, on the local chain only", "relayed: allow MANA", "V3 may spend B’s local MANA");
    p.send("use case", "A", "Cancels before the approval reply reaches B", "cancel");
  },
  "UC-12x": p => {
    p.sign("B", "Signs the original 1 MANA purchase once", "The runner holds the POST and simulates a refusal");
    p.send("use case", "A", "Cancels while B's POST is held", "cancel");
  },
  ...Object.fromEntries([...matrix, ...creditListings].map(row => [row.id, signsPurchase(row.id) ? afterCancellation(!row.resale) : (p: Pages) => {
    if (row.end === "used") p.send("use case", "C", "Takes A's one-use listing for 1 MANA on local Amoy", "take a listing or an offer");
    else if (row.end !== "expired") {
      p.send("use case", "A", "Cancels the seeded listing on local Amoy", "cancel");
      if (row.end === "repriced") p.sign("A", "Lists it again at 1.5 MANA", "The replacement listing on local Amoy");
    }
  }])),
  "UC-18n": p => {
    p.relayed("A", "Accepts B's seeded 1 MANA offer on local Amoy", "relayed: buy a token", "A's wearable goes to B once");
    p.sold("A");
  },
  "UC-08g": newFor("A", p => p.buysNew("A", { count: 2, amount: 3 })),
  "UC-16c": localBid, "UC-43a": localBid, "UC-44a": localBid,
};

function worldCost(id: WorldBuy) {
  const { currency, cap, kind } = worldLimits[id];
  return (p: Pages) => {
    const costs = "One " + kind + " in the world, up to " + cap + " " + currency;
    if (currency === "MANA") {
      p.relayed("A", costs, "relayed: buy a listed new item", "One purchase with permission for the exact venue");
      p.pays("A", STORE_FEE, cap);
    } else {
      p.relayed("A", costs, "relayed: pay with Credits", "One authorization and settlement, no MANA");
      p.entry.stays.push(holdExpiry);
    }
  };
}

function resalePurchase(what: "mask" | "NAME") {
  return (p: Pages) => {
    if (what === "mask") p.mask();
    p.given("B", "market", false);
    p.given("A", what === "mask" ? "masks" : "sellsNames", true);
    p.sign("A", `A public V3 ${what} listing at 1 MANA`, "Signing costs no gas. Anyone may buy it once until it is cancelled or expires.");
    p.entry.stays.push(`A's ${what} is public at 1 MANA. Anyone could buy it before B. B keeps it if the purchase succeeds.`);
    p.allows("B", "market", { relay: false, exactly: "1" });
    p.send("use case", "B", `Buys A's ${what} for 1 MANA`, "take a listing or an offer");
    if (what === "mask") p.givesMask(true);
    else p.resaleProceeds();
    p.opened("A", `the ${what} listing if still open`);
  };
}

export const SENDS: Record<string, (p: Pages) => void> = {
  "IW-02": worldCost("IW-02"), "IW-03": worldCost("IW-03"),
  "IW-21": worldCost("IW-21"), "IW-22": worldCost("IW-22"),
  "UC-29f": p => {
    p.given("B", "holds", true);
    p.sign("B", "Lists its own free LAND for rent", "Anyone may rent it for one or seven days at 1 MANA a day until removal or expiry.");
    p.send("use case", "email account", "Authorizes exactly 1 MANA if needed", "allow MANA");
    p.send("use case", "email account", "Rents B's LAND for one day", "rent");
    p.entry.moves.push({ from: "email account", to: "B and the Rentals contract", mana: 1 });
    p.entry.stays.push("B's LAND stays locked for 24 hours after acceptance, then B can claim it. No rental allowance remains.");
    p.entry.stays.push("B takes down its rental listing if the LAND wasn't rented, and pays the gas. If that fails, anyone can rent it until it expires.");
    p.entry.stays.push("The Rentals contract keeps B's permission for its LAND.");
  },
  "UC-30c": p => {
    p.given("B", "rentals", false);
    p.send("use case", "email account", "Authorizes the Rentals contract for LAND if needed", "allow items");
    p.sign("email account", "Lists the selected LAND for rent", "Anyone may rent it for one day at 1 MANA until removal or expiry.");
    p.allows("B", "rentals", { relay: false, exactly: "1 MANA" });
    p.send("use case", "B", "Rents the selected LAND for a day", "rent");
    p.pays("B", "the email account", 1 - FEE);
    p.pays("B", "the Rentals contract", FEE);
    p.entry.stays.push("If B sends no rent, the email account takes the listing down and pays the gas. The LAND stays locked for 24 hours from the rental block, with B allowed to publish on it, then until the email account claims it in a separate run. Rentals keeps permission for future listings.");
  },
  "UC-28d": emailRentsOut,
  "UC-28e": emailRentsOut,
  "UC-31c": p => p.send("use case", "email account", "Transfers the purchased LAND to B", "transfer a LAND"),
  "UC-27d": p => {
    p.notPartly("B", "market");
    p.given("B", "market", true);
    p.offersOnly("B");
    p.send("use case", "email account", "Authorizes LAND sales if needed", "allow items");
    p.send("use case", "email account", "Sells the selected LAND to B", "take a LAND's listing or offer");
    p.pays("B", "the email account", 1 - FEE);
    p.pays("B", "the marketplace", FEE);
    p.closed("B");
    p.entry.stays.push("B keeps the LAND. The marketplace retains permission for LAND sales.");
    p.entry.stays.push("B cancels its offer if it wasn't accepted, and pays the gas. If that fails, the LAND's owner can take 1 MANA until it expires.");
    p.entry.stays.push("The marketplace keeps B's permission to spend any amount of its MANA.");
  },
  "UC-27e": p => emailBuys(p, true),
  "UC-25j": p => emailBuys(p, false),
  "UC-26d": p => emailLists(p, [1]),
  "UC-26e": p => emailLists(p, [1, 1.5]),
  "UC-43h": emailBid,
  "UC-27c": emailBid,
  "UC-01a": firstNew(1, true),
  "UC-01b": firstNew(1, false),
  "UC-01c": newFor("A", (p) => p.buysNew("A")),
  "UC-01d": newFor("A", (p) => p.buysNew("A", { relay: false })),
  "UC-01e": newFor("A", (p) => p.buysNew("A")),
  "UC-01f": newFor("A", (p) => p.buysNew("A")),
  "UC-01l": newFor("A", (p) => p.buysNew("A", { elsewhere: true })),
  "UC-02a": (p) => p.buysWithCredits("A"),
  // It leaves before the end, and may get nothing.
  "UC-02d": (p) => p.buysWithCredits("A", { sure: false }),
  "UC-02e": (p) => p.buysWithCredits("A", { relay: false }),
  "UC-07a": firstNew(2, true),
  "UC-07b": newFor("A", (p) => p.buysNew("A", { count: 2 })),
  "UC-07c": newFor("A", (p) => p.buysNew("A", { count: 2 })),
  "UC-07d": newFor("A", (p) => {
    p.given("A", "market", false);
    p.buysNew("A");
    p.allows("A", "market");
    p.buysNew("A", { listed: true, or: true });
  }),
  "UC-07e": (p) => p.buysWithCredits("A", { count: 2 }),
  "UC-07g": newFor("A", (p) => p.buysNew("A", { count: 2 })),
  "UC-08a": newFor("A", (p) => p.buysNew("A")),
  "UC-08h": (p) => SENDS["UC-08c"]!(p),
  "UC-08c": newFor("A", (p) => {
    p.given("A", "market", true);
    p.buysNew("A");
    p.buysNew("A", { listed: true });
  }),
  "UC-11a": sale("B", true, true),
  "UC-11b": sale("A", false),
  "UC-11e": sale("B", true),
  "UC-11f": listedBy("A", (p) => {
    p.given("B", "market", true);
    p.refused("B", "Buys A's token for 1 MANA", "take a listing or an offer", `Takes 1 test MANA. ${ONCE}`);
    p.sold("A");
  }),
  "UC-12a": listedBy("A"),
  "UC-12c": listedBy("A", (p) => p.cancels("A")),
  // Its listing ends by itself, two minutes later.
  "UC-12e": (p) => {
    p.has("A");
    p.given("A", "items", true);
    p.sign("A", "A listing at 1 MANA", "Anyone may buy that token for 1 test MANA, for two minutes.");
  },
  "UC-12d": listedBy("A", (p) => {
    p.cancels("A");
    p.lists("A", "1.5");
  }),
  "UC-12f": listedBy("A", (p) => {
    p.send("use case", "A", "Transfers the token to B, outside the Shop", "transfer");
    p.gives("A");
  }),
  "UC-13a": (p) => {
    p.has("B");
    p.given("B", "items", false);
    p.allows("B", "items");
    p.lists("B");
  },
  "UC-13b": listedBy("A"),
  "UC-13e": offeredBy("B", listedBy("A")),
  "UC-14a": listedBy("A", (p) => {
    p.cancels("A");
    p.lists("A", "1.5");
  }),
  "UC-14b": listedBy("A", (p) => {
    p.cancels("A", { relay: false });
    p.lists("A", "1.5");
  }),
  "UC-15a": listedBy("A", (p) => p.cancels("A")),
  "UC-15b": listedBy("A", (p) => p.cancels("A", { relay: false })),
  "UC-16a": (p) => {
    p.has("B");
    p.given("A", "market", false);
    p.allows("A", "market");
    p.offersOnly("A");
  },
  "UC-16b": offeredBy("B"),
  "UC-16d": offeredBy("B", (p) => {
    p.cancels("B", { what: "its first offer" });
    p.offersOnly("B", "0.5");
  }),
  "UC-17a": offeredBy("B", (p) => p.cancels("B", { what: "its offer" })),
  "UC-17b": offeredBy("B", (p) => p.cancels("B", { what: "its offer", relay: false })),
  "UC-18a": offeredBy("B", (p) => {
    p.given("A", "items", true);
    p.relayed("A", "Accepts B's offer of 1 MANA", "relayed: buy a token", `Only B's offer for this token. ${ONCE}`);
    p.sold("A");
  }),
  "UC-18b": offeredBy("A", (p) => {
    p.given("B", "items", false);
    p.allows("B", "items");
    p.relayed("B", "Accepts A's offer of 1 MANA", "relayed: buy a token", `Only A's offer for this token. ${ONCE}`);
    p.sold("B");
  }),
  "UC-19a": offeredBy("B", listedBy("A", undefined, "2")),
  "UC-19b": offeredBy("B", (p) => {
    p.given("A", "items", true);
    p.spends("B");
  }),
  "UC-19c": offeredBy("A", (p) => {
    p.given("B", "items", true);
    p.given("A", "market", false);
  }),
  "UC-19e": offeredBy("B", (p) => {
    p.send("use case", "A", "Transfers the token to C", "transfer");
    p.send("cleanup", "C", "Sends the token back to A", "transfer");
  }),
  "UC-19f": offeredBy("B"),
  "UC-20a": (p) => {
    p.has("A");
    p.relayed("A", "Transfers a token to B", "relayed: transfer", `Moves that token to B. ${ONCE}`);
    p.gives("A");
  },
  "UC-20c": listedBy("A"),
  "UC-20g": (p) => SENDS["UC-20d"]!(p),
  "UC-20d": (p) => {
    p.has("A");
    p.refused("A", "Transfers a token to B", "transfer", `Moves that token to B. ${ONCE}`);
    p.gives("A");
  },
  "UC-21a": (p) => {
    const on = ["store", "market", "items"] as const;
    p.noOthers("A");
    for (const what of on) p.given("A", what, true);
    for (const what of on) p.stops("A", what);
  },
  "UC-21c": listedBy("B", (p) => {
    p.given("B", "items", false);
    p.given("A", "market", true);
    p.given("B", "items", true);
  }),
  "UC-25a": listedBy("A", (p) => {
    p.given("B", "market", false);
    p.buysLand("B");
  }),
  "UC-25b": (p) => {
    p.has("A", "estates");
    p.gives("A", "estates");
    p.entry.notCounted = "B buys an Estate for 1 MANA, and this plan doesn't know yet what that takes";
  },
  "UC-05f": (p) => {
    makerLists(p, ["the item"]);
    makerCancels(p);
  },
  "UC-22a": (p) => {
    opensAndCloses(p);
    makerLists(p, ["the item"]);
    p.send("cleanup", MAKER, "Stops letting the marketplace sell them, as before", "close sales");
    makerCancels(p);
  },
  "UC-22b": (p) => {
    makerLists(p, ["the item"]);
    p.relayed(MAKER, "Removes the listing in Manage", "relayed: cancel", "Only the listing just signed.", "cancel");
    p.entry.cancels.push("The creator cancels once if the page did not submit the removal.");
  },
  "UC-02f": (p) => {
    discounts(p);
    p.buysWithCredits("B", { sure: false });
    p.send("cleanup", MAKER, "Ends its discount", "end a discount");
    p.entry.cancels.push(`${MAKER} ends its discount`);
    p.entry.stays.push("The copy that B bought. The creator's listing stays open for the copies left.");
  },
  "UC-22c": (p) => {
    p.buysWithCredits("B", { sure: false });
    p.entry.stays.push("The copy that B bought. The creator's listing stays open for the copies left.");
  },
  "UC-22e": (p) => {
    p.relayed(MAKER, "Issues two copies to B", "relayed: issue", `Gives B those copies. ${ONCE}`);
    p.entry.stays.push("The two copies, with B.");
  },
  "UC-22f": (p) => {
    makerLists(p, ["the wearable", "the emote"]);
    makerCancels(p, 2);
  },
  "UC-23a": (p) => {
    makerLists(p, ["the item"]);
    p.relayed(MAKER, "Cancels its listing", "relayed: cancel", "Nothing: it cancels that one.", "cancel");
    makerLists(p, ["the item, at the new price"]);
    makerCancels(p);
  },
  "UC-23b": (p) => {
    makerLists(p, ["the item"]);
    p.relayed(MAKER, "Cancels its listing", "relayed: cancel", "Nothing: it cancels that one.", "cancel");
  },
  "UC-24a": (p) => {
    discounts(p);
    p.send("cleanup", MAKER, "Ends its discount", "end a discount");
    p.entry.cancels.push(`${MAKER} ends its discount`);
  },
  "UC-24b": (p) => {
    discounts(p);
    p.send("use case", MAKER, "Ends its discount", "end a discount");
  },
  "UC-21g": (p) => {
    p.given("A", "market", true);
    p.stops("A", "market");
  },
  "UC-25c": listedBy("A", (p) => {
    p.allowsLess("B");
    p.buysLand("B");
  }),
  "UC-26a": (p) => {
    p.has("A");
    p.given("A", "items", false);
    p.allows("A", "items", { relay: false });
    p.lists("A");
  },
  "UC-26b": listedBy("A", (p) => {
    p.cancels("A");
    p.lists("A", "1.5");
  }),
  "UC-26c": listedBy("A", (p) => p.cancels("A")),
  "UC-27a": offeredBy("B", (p) => {
    p.given("A", "items", false);
    p.allows("A", "items", { relay: false });
    p.send("use case", "A", "Accepts B's offer of 1 MANA for its LAND", "take a LAND's listing or offer");
    p.sold("A");
  }),
  "UC-27b": offeredBy("B", (p) => p.cancels("B", { what: "its offer" })),
  "UC-28a": (p) => {
    p.has("A");
    p.given("A", "holds", false);
    p.allows("A", "holds", { relay: false });
    p.rental();
  },
  "UC-28b": (p) => {
    p.forRent();
    p.endsRental();
    p.rental("1 day at 2 MANA");
  },
  "UC-28c": (p) => {
    p.forRent();
    p.endsRental();
  },
  "UC-29a": (p) => p.rented(),
  "UC-29b": (p) => p.rented(),
  "UC-29g": (p) => {
    p.has("A");
    p.given("A", "items", true);
    p.lists("A");
    p.rented();
    // The rental ends its own listing, and leaves the sale's.
    p.opened("A", "its listing");
  },
  "UC-29h": listedBy("A", (p) => {
    p.forRent();
    p.given("B", "market", false);
    p.buysLand("B");
    p.opened("A", "its rental listing");
  }),
  "UC-30a": (p) => p.claims(),
  "UC-30d": listedBy("A", (p) => {
    p.rented("tokens", true);
    p.opened("A", "its listing");
  }),
  "UC-30b": (p) => {
    p.wasRented();
    p.given("A", "holds", true);
    p.rental();
    p.entry.stays.push("The LAND, with the Rentals contract, still A's to claim back.");
  },
  "UC-31a": (p) => {
    p.has("A");
    p.send("use case", "A", "Transfers a LAND to B", "transfer a LAND");
    p.gives("A");
  },
  "UC-32a": registerName,
  "UC-32h": registerName,
  "UC-33a": resalePurchase("NAME"),
  "UC-33f": p => {
    p.given("B", "sellsNames", true);
    p.sign("B", `A public V3 NAME listing at ${NAME_LISTINGS[0]} MANA`, "Signing costs no gas. Anyone may buy it until cancellation.");
    p.opened("B", "the NAME listing if still open");
    p.entry.stays.push("B's NAME is public. Anyone could buy it. A only signs in and returns to Buy.");
  },
  "UC-33c": p => {
    p.send("use case", "A", "Transfers its NAME to B", "transfer");
    p.send("cleanup", "B", "Returns the same NAME to A", "transfer");
    p.entry.stays.push("A gets its NAME back. If a transfer is still uncertain, check ownership before another attempt.");
  },
  "UC-33e": p => {
    p.given("A", "sellsNames", true);
    for (const price of NAME_LISTINGS) {
      p.sign("A", "A public NAME listing at " + price + " MANA", "Anyone may buy this NAME until the listing is cancelled.");
      p.cancels("A", { what: "the NAME listing at " + price + " MANA" });
    }
    p.entry.stays.push("A could lose the NAME if anyone buys it before cancellation. Otherwise A keeps the NAME off sale. The marketplace permission returns to its starting state.");
  },
  "UC-43b": resalePurchase("mask"),
  "UC-43c": (p) => {
    p.mask();
    p.given("A", "masks", false);
    p.allows("A", "masks", { relay: false });
    for (const price of ["1", "1.5"]) {
      p.sign("A", `A listing at ${price} MANA`, `Anyone may buy this mask once for ${price} MANA through the end of the day 30 days from now or until cancelled.`);
      p.cancels("A", { what: `its listing at ${price} MANA` });
    }
    p.entry.stays.push("A keeps the mask off sale. If interrupted A pays to cancel any open listing. The collection permission returns to its starting state after this case.");
  },
  "UC-43d": (p) => {
    p.mask();
    p.allows("B", "market", { relay: false, exactly: "1" });
    p.sign("B", "An offer of 1 MANA", "The owner can sell this mask to B once for 1 MANA through the end of the day 30 days from now or until cancelled. The approval lasts until spent or revoked.");
    p.given("A", "masks", false);
    p.allows("A", "masks", { relay: false });
    p.send("use case", "A", "Accepts B's offer of 1 MANA for this mask", "take a listing or an offer");
    p.givesMask(true);
    p.entry.stays.push("If interrupted B pays to cancel the open offer and revoke any unused approval. Both permissions return to their starting state after this case.");
  },
  "UC-43e": (p) => {
    p.mask();
    p.send("use case", "A", "Transfers one mask to B", "transfer");
    p.givesMask(false);
  },
  "UC-44b": (p) => {
    p.has("A", "estates");
    p.given("A", "sellsEstates", false);
    p.allows("A", "sellsEstates", { relay: false });
    p.lists("A", undefined, "estates");
    p.cancels("A");
  },
  "UC-44c": (p) => {
    p.has("A", "estates");
    p.given("B", "market", true);
    p.offersOnly("B");
    p.given("A", "sellsEstates", false);
    p.allows("A", "sellsEstates", { relay: false });
    p.send("use case", "A", "Accepts B's offer of 1 MANA for its Estate", "take a LAND's listing or offer");
    p.sold("A", 1, "estates");
  },
  "UC-44h": (p) => p.rented("estates"),
  "UC-44d": (p) => {
    p.has("A", "estates");
    p.given("A", "holdsEstates", false);
    p.allows("A", "holdsEstates", { relay: false });
    p.rental(undefined, "Estate");
    p.endsRental();
  },
  "UC-44e": (p) => {
    p.has("A", "estates");
    p.send("use case", "A", "Transfers its Estate to B", "transfer a LAND");
    p.send("use case", "B", "Sends the Estate back to A", "transfer a LAND");
  },
};

/** Those that start from an Estate: only for them does a plan read who has one. */
export const WITH_ESTATES: readonly string[] = ["UC-25b", "UC-44b", "UC-44c", "UC-44d", "UC-44e", "UC-44h"];

/** What a kind of call costs, in POL or ETH. */
export const costOf = (gas: Gas, { gwei, how }: Price) => (GAS[gas][how === "usual" ? 0 : 1] * gwei) / 1e9;
/** The same for a transaction. One sent only if the relay refuses counts only at most. */
const costNow = (t: Sent, price: Price) => (t.spare && price.how === "usual" ? 0 : costOf(t.gas, price));
export const measured = (gas: Gas) => GAS[gas][2];

/** Follows the wallets through `cases`, in their order, and then puts the permissions back. `target`: what a top-up brings a
 * wallet up to. */
export function planOf(cases: Scenario[], start: Start, target: Record<Place["name"], Funds>, prices: Record<Place["name"], Price>, hats?: HatsState): Entry[] {
  const now = structuredClone(start);
  const price = parseEther(PRICE);
  const entries = cases.map((s): Entry => {
    const send = s.id === PREPARE ? (p: Pages) => {
      if (!hats) throw new Error("Read the collection before planning prepare-hats");
      if (!hats.enabled) p.relayed(MAKER, "Allow the marketplace to sell E2E Hats", "relayed: open sales", "The marketplace may mint items for signed listings");
      if (!hats.own) makerLists(p, ["Hat on sale at 1 Credit"]);
      if (!hats.discount) makerLists(p, ["Hat for discounts at 10 Credits"]);
      p.entry.stays.push("E2E Hats permission stays on. Hat on sale stays listed at 1 Credit and Hat for discounts at 10 Credits.");
    } : s.id === "UC-30c" && s.claimOnly
      ? (p: Pages) => p.send("use case", "email account", "Claims the selected LAND after the rental expires", "claim")
      : ((s.localOnly || newCards(s.id)) && s.sends && LOCAL_SENDS[s.id]) || SENDS[s.id];
    if (!send) throw new Error(`lib/plan.mts doesn't say what ${s.id} sends`);
    const on = networkOf(s) === "amoy" ? "Amoy" : "Sepolia";
    const at = now[on];
    const p = new Pages({ id: s.id, title: s.title, on, sends: [], signs: [], moves: [], cancels: [], stays: [] }, at, prices[on]);
    const before = structuredClone(at);
    const needs = (s.needs ?? TWO_OF_EACH)(price);
    const funds = (name: Funded) => {
      const wallet = at[name];
      if (!wallet) throw new Error(`Missing balances for ${name} on ${on}`);
      const { gas, mana } = balance(wallet);
      return { to: "0x" as const, name, funds: { gas: gas < 0n ? 0n : gas, mana }, needs: needs[name === "B" ? "b" : "a"] };
    };
    const skip = s.id === PREPARE || cancelledLocal(s.id) || tradesMasks(s) || newCards(s.id) || s.email || s.inWorld || s.polygonFirst;
    for (const t of skip ? [] : planTopUps([funds(s.creator ? MAKER : "A"), funds("B")], target[on])) {
      const x = t.name as Funded;
      const [gas, mana] = [Number(formatEther(t.gas)), Number(formatEther(t.mana))];
      if (gas) p.send("top-up", "the treasury", `Gives ${x} ${formatEther(t.gas)} ${on === "Amoy" ? "POL" : "ETH"}`, "send POL", { gives: { to: x, gas } });
      if (mana) {
        p.send("top-up", "the treasury", `Gives ${x} ${formatEther(t.mana)} test MANA`, "send MANA", { gives: { to: x, mana } });
        p.entry.moves.push({ from: "the treasury", to: x, mana });
      }
      change(at[x]!, "gas", t.gas);
      change(at[x]!, "mana", t.mana);
    }
    try {
      if (newCards(s.id) && !s.localOnly) p.entry.stays.push("Requires sufficient Store permission before Buy. No permission changes.");
      if (s.id === "IW-02" || s.id === "IW-03") {
        if (s.worldLocal && (at.A.allows.market !== true || at.A.allows.store !== true))
          p.relayed("A", "Only if needed on the disposable fork, allow unlimited MANA for the selected venue", "relayed: allow MANA", "Remains on the fork");
        if (!s.worldLocal) p.entry.stays.push("Requires sufficient permission for the sale venue before Buy. No permission changes.");
      }
      send(p);
    } catch (e) {
      if (!(e instanceof Cant)) throw e;
      p.entry.cant = e.message;
      // Not started, so neither wallet gets anything for it.
      if (e instanceof Waits || (s.mayBeFreed && p.entry.sends.every((t) => t.part === "top-up"))) {
        Object.assign(at.A, before.A);
        Object.assign(at.B, before.B);
        if (at[MAKER] && before[MAKER]) Object.assign(at[MAKER], before[MAKER]);
        p.entry.sends = [];
        p.entry.moves = [];
      }
    }
    p.tidies();
    if (tradesMasks(s) && at.A.allows.masks !== before.A.allows.masks) {
      for (const { does, gas } of toLeave(on, "masks", at.A.allows.masks ?? false, before.A.allows.masks ?? false))
        p.send("cleanup", "A", does, gas);
      at.A.allows.masks = before.A.allows.masks ?? false;
    }
    return p.entry;
  });
  const emailed = new Set(cases.filter((s) => s.email).map((s) => s.id));
  for (const on of ["Amoy", "Sepolia"] as const) {
    // An email case puts no permission back.
    if (!entries.some((e) => e.on === on && !emailed.has(e.id))) continue;
    const back = new Pages({ id: `end, ${on}`, title: "The permissions go back to what they were", on, sends: [], signs: [], moves: [], cancels: [], stays: [] }, now[on], prices[on]);
    for (const x of ["A", "B"] as const) {
      for (let n = now[on][x].others ?? 0; n < (start[on][x].others ?? 0); n++) back.send("cleanup", x, "Turns on again a permission it had", "allow items");
      for (const what of Object.keys(CALLED) as Allowed[]) {
        for (const { does, gas } of toLeave(on, what, now[on][x].allows[what] ?? false, start[on][x].allows[what] ?? false)) back.send("cleanup", x, `${does}, as before`, gas);
      }
    }
    if (back.entry.sends.length) entries.push(back.entry);
  }
  return entries;
}

export type Cost = { cost: number; transactions: number; gives: { gas: number; mana: number } };
/** What each one pays for gas over `entries`, and what the treasury gives besides. */
export function costBy(entries: Entry[], price: Price): Map<string, Cost> {
  const by = new Map<string, Cost>();
  for (const t of entries.flatMap((e) => e.sends)) {
    const c = by.get(t.paidBy) ?? { cost: 0, transactions: 0, gives: { gas: 0, mana: 0 } };
    by.set(t.paidBy, {
      cost: c.cost + costNow(t, price),
      transactions: c.transactions + (t.spare && price.how === "usual" ? 0 : 1),
      gives: { gas: c.gives.gas + (t.gives?.gas ?? 0), mana: c.gives.mana + (t.gives?.mana ?? 0) },
    });
  }
  return by;
}

/** What a payer holds, and the gas it must keep. */
export type Holds = { gas: number; mana: number; keeps: number };
export type Short = { who: string; at: string; gas: number; mana: number };
/** Who would run short over `entries`, the first one first: in which use case, and what more it would need for all of them.
 * The wallets' MANA is brought up as they go, so only the treasury's can be short. */
export function shortOf(entries: Entry[], price: Price, holds: Record<string, Holds>): Short[] {
  const left = structuredClone(holds);
  const short = new Map<string, Short>();
  for (const e of entries) {
    for (const t of e.sends) {
      const payer = left[t.paidBy];
      if (!payer) continue;
      payer.gas -= costNow(t, price) + (t.gives?.gas ?? 0);
      payer.mana -= t.gives?.mana ?? 0;
      const gets = t.gives && left[t.gives.to];
      if (gets) {
        gets.gas += t.gives!.gas ?? 0;
        gets.mana += t.gives!.mana ?? 0;
      }
      const [gas, mana] = [Math.max(0, payer.keeps - payer.gas), Math.max(0, -payer.mana)];
      if (gas < 1e-9 && mana < 1e-9) continue;
      const was = short.get(t.paidBy);
      short.set(t.paidBy, { who: t.paidBy, at: was?.at ?? e.id, gas: Math.max(gas, was?.gas ?? 0), mana: Math.max(mana, was?.mana ?? 0) });
    }
  }
  return [...short.values()];
}
export const relayCalls = (entries: Entry[], x: Who | typeof MAKER) => entries.flatMap((e) => e.sends).filter((t) => t.by === x && t.paidBy === "the relay").length;
