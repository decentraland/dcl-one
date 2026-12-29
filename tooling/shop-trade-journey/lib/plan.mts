// What a run with `--spend-gas` would send and sign, worked out before it: each transaction, who sends it and who pays for it,
// each signature and what it lets others do, and what it would cost at a price of gas. It sends nothing: it reads the
// wallets' balances, tokens and permissions once, and follows them from one use case to the next.
import { formatEther, parseEther } from "viem";
import { planTopUps, TWO_OF_EACH, type Funds } from "./funding.mts";
import { networkOf } from "./levels.mts";
import type { Place } from "./places.mts";
import type { Scenario } from "./scenarios.mts";

type Who = "A" | "B";
/** The gas of each kind of call, usual and high, and whether the usual was read from receipts of these runs. */
const GAS = {
  "send POL": [21_000, 21_000, true], "send MANA": [48_600, 66_600, true],
  "relayed: allow MANA": [82_700, 100_700, true], "relayed: allow items": [94_500, 112_500, true], "relayed: disallow": [60_400, 72_600, true],
  "relayed: buy new": [380_600, 416_500, true], "relayed: buy two new": [597_000, 640_000, false], "relayed: buy a listed new item": [480_000, 560_000, false],
  "relayed: buy a token": [457_000, 489_000, true], "relayed: cancel": [95_300, 113_200, true], "relayed: transfer": [115_000, 160_000, false],
  "buy new": [349_700, 420_000, true], "buy two new": [565_000, 620_000, false], "take a listing or an offer": [424_400, 434_200, true],
  "relayed: pay with Credits": [520_000, 620_000, false], "relayed: pay for two with Credits": [740_000, 860_000, false], "pay with Credits": [480_000, 580_000, false],
  "allow MANA": [46_000, 60_000, false], "allow items": [47_000, 60_000, false], "disallow": [30_000, 50_000, false], "cancel": [72_000, 100_000, false], "transfer": [80_000, 120_000, false],
  "take a LAND's listing or offer": [350_000, 500_000, false], "transfer a LAND": [130_000, 220_000, false],
  "list the old way": [130_000, 200_000, false], "offer the old way": [190_000, 260_000, false], "take an old offer": [200_000, 300_000, false],
  "rent": [350_000, 500_000, false], "take a rental down": [55_000, 80_000, false], "claim": [140_000, 230_000, false],
} as const satisfies Record<string, readonly [number, number, boolean]>;
type Gas = keyof typeof GAS;

/** `part`: what it is for. `spare`: sent only when the relay refuses the one before it. */
export type Sent = { part: "top-up" | "setup" | "use case" | "cleanup"; by: string; paidBy: string; does: string; gas: Gas; spare?: true; gives?: { to: Who; gas?: number; mana?: number } };
export type Signed = { by: Who; what: string; lets: string };
export type Moved = { from: string; to: string; mana: number };
export type Entry = { id: string; title: string; on: Place["name"]; sends: Sent[]; signs: Signed[]; moves: Moved[]; cancels: string[]; stays: string[]; cant?: string; notCounted?: string };
/** A price of gas, and whether each call takes what it usually does or the most it has. */
export type Price = { gwei: number; how: "usual" | "high" };

/** What each contract can be allowed: the Collection Store and Marketplace V3 to take MANA, the marketplace to move the
 * collection's items or the LANDs, and Rentals to take MANA and to hold LANDs. */
type Allowed = "store" | "market" | "items" | "rentals" | "holds" | "holdsEstates" | "sellsWearables" | "sellsNames" | "olderMarket" | "olderBids";
/** Those that are for tokens, and not for MANA. */
const FOR_TOKENS: readonly Allowed[] = ["items", "holds", "holdsEstates", "sellsWearables", "sellsNames", "olderMarket"];
const CALLED: Record<Allowed, string> = {
  store: "the Collection Store take its MANA", market: "the marketplace take its MANA", items: "the marketplace sell its items",
  rentals: "the Rentals contract take its MANA", holds: "the Rentals contract hold its LANDs",
  holdsEstates: "the Rentals contract hold its Estates", sellsWearables: "the marketplace sell its wearables there", sellsNames: "the marketplace sell its NAMEs",
  olderMarket: "the older marketplace sell its items", olderBids: "the older bids contract take its MANA",
};
/** One wallet on one testnet: its coins, how many tokens it could sell, and what it allows, or allows only up to an amount.
 * `estates`, `wearables`, `names`: how many Estates, wearables on Sepolia and NAMEs it could sell, when some use case starts from one. `others`: how many other permissions it has on. `ended`: its LANDs whose rental is over, still with the Rentals contract. */
export type Wallet = { gas: number; mana: number; tokens: number; estates?: number; wearables?: number; names?: number; allows: Partial<Record<Allowed, Allows>>; others?: number; ended?: number };
export type Allows = boolean | "partly";
/** What it takes to leave a permission so. Sepolia's MANA takes another amount only once none is allowed. */
const toLeave = (on: Place["name"], what: Allowed, was: Allows, is: Allows): { does: string; gas: Gas }[] => {
  const stop = { does: `Stops letting ${CALLED[what]}`, gas: "disallow" } as const;
  if (was === is) return [];
  if (!is) return [stop];
  return [...(was && on === "Sepolia" ? [stop] : []), { does: `Lets ${CALLED[what]}`, gas: FOR_TOKENS.includes(what) ? "allow items" : "allow MANA" }];
};
export type Start = Record<Place["name"], Record<Who, Wallet>>;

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

/** What a wallet has of each kind, as it is called, and what lets the marketplace sell it. */
type Pool = "tokens" | "estates" | "wearables" | "names";
const POOLS: Record<Pool, { called: string; sells: Allowed }> = {
  tokens: { called: "a token", sells: "items" }, estates: { called: "an Estate", sells: "items" }, wearables: { called: "a wearable", sells: "sellsWearables" }, names: { called: "a NAME", sells: "sellsNames" },
};

class Pages {
  readonly entry: Entry;
  /** What the use case is about. */
  pool: Pool = "tokens";
  readonly #at: Record<Who, Wallet>;
  readonly #price: Price;
  #open: { by: Who; what: string }[] = [];
  constructor(entry: Entry, at: Record<Who, Wallet>, price: Price) {
    [this.entry, this.#at, this.#price] = [entry, at, price];
  }
  send(part: Sent["part"], by: string, does: string, gas: Gas, { paidBy = by, spare = false, gives }: { paidBy?: string; spare?: boolean; gives?: Sent["gives"] } = {}) {
    const sent: Sent = { part, by, paidBy, does, gas, ...(spare ? { spare: true } : {}), ...(gives ? { gives } : {}) };
    this.entry.sends.push(sent);
    if (paidBy === "A" || paidBy === "B") this.#at[paidBy].gas -= costNow(sent, this.#price);
  }
  sign(by: Who, what: string, lets: string) {
    this.entry.signs.push({ by, what, lets });
  }
  /** A signature that the relay sends and pays for. `or`: what the wallet sends by itself if the relay refuses it. */
  relayed(by: Who, does: string, gas: Gas, lets: string, or?: Gas) {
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
  /** How a permission is left by what was already counted. */
  setsTo(x: Who, what: Allowed, on: boolean) {
    this.#at[x].allows[what] = on;
  }
  /** Every permission it has besides those three is turned off first. */
  noOthers(x: Who) {
    for (const what of ["olderMarket", "olderBids"] as const) this.given(x, what, false);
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
  get sells(): Allowed {
    return POOLS[this.pool].sells;
  }
  has(x: Who, what: Pool = this.pool) {
    const { called } = POOLS[what];
    if ((this.#at[x][what] ?? 0) > 0) return;
    if ((this.#at[other(x)][what] ?? 0) < 1) throw new Cant(`${x} needs ${called}, and neither wallet has one left`);
    this.send("setup", other(x), `Gives ${x} ${called}, since it has none left`, this.entry.on === "Amoy" || what === "wearables" || what === "names" ? "transfer" : "transfer a LAND");
    this.gives(other(x), what);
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
  gives(x: Who, what: Pool = this.pool) {
    this.#at[x][what] = (this.#at[x][what] ?? 0) - 1;
    this.#at[other(x)][what] = (this.#at[other(x)][what] ?? 0) + 1;
  }
  pays(from: Who, to: string, mana: number) {
    this.entry.moves.push({ from, to, mana });
    this.#at[from].mana = round(this.#at[from].mana - mana);
  }
  /** `x`'s token goes to the other one, who pays for it. */
  sold(x: Who, mana = 1) {
    const kept = round(mana * (1 - FEE));
    this.pays(other(x), x, kept);
    this.pays(other(x), "the marketplace's fee and the creator's", round(mana - kept));
    this.#at[x].mana = round(this.#at[x].mana + kept);
    this.gives(x);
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
  lists(x: Who, price = "1") {
    this.has(x);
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
  buysNew(x: Who, { count = 1, relay = true, or = false, listed = false, elsewhere = false } = {}) {
    const what = `${count === 1 ? "a new item" : `${count} new items`}${listed ? " that its creator listed" : ""} for ${count} MANA`;
    const lets = `Takes ${count} test MANA. ${ONCE}`;
    if (!relay) this.refused(x, `Buys ${what}`, "buy new", lets);
    else this.relayed(x, `Buys ${what}`, listed ? "relayed: buy a listed new item" : count === 1 ? "relayed: buy new" : "relayed: buy two new", lets, or ? (listed ? "take a listing or an offer" : count === 1 ? "buy new" : "buy two new") : undefined);
    this.pays(x, STORE_FEE, count);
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
  forRent() {
    this.has("A");
    this.given("A", "holds", true);
    this.rental();
  }
  endsRental() {
    this.send("use case", "A", "Takes its rental listing down", "take a rental down");
    this.closed("A");
  }
  rented() {
    this.forRent();
    this.given("B", "rentals", false);
    this.allows("B", "rentals", { relay: false, exactly: "1 MANA" });
    this.send("use case", "B", "Rents A's LAND for a day", "rent");
    // What A gets isn't counted, so a plan may bring A up once more than it takes.
    this.pays("B", "A, less the Rentals contract's fee", 1);
    this.closed("A");
    this.#at.A.tokens--;
    this.entry.stays.push("The LAND, with the Rentals contract, for the day that was paid. A claims it back after that.");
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
  p.given(x, p.sells, true);
  p.lists(x, price);
  then(p);
};
const offeredBy = (x: Who, then: (p: Pages) => void = () => {}) => (p: Pages) => {
  p.offers(x);
  then(p);
};
/** One about something else than a run's items or a LAND. */
const about = (pool: Pool, then: (p: Pages) => void) => (p: Pages) => {
  p.pool = pool;
  then(p);
};
const buysOne = listedBy("A", (p) => {
  p.given("B", "market", false);
  p.allows("B", "market", { relay: false, exactly: "1 MANA" });
  p.send("use case", "B", "Buys it from A for 1 MANA", "take a listing or an offer");
  p.sold("A");
});
const repricesOne = (p: Pages) => {
  p.cancels("A");
  p.lists("A", "1.5");
  p.cancels("A");
};
const sendsOne = (p: Pages) => {
  p.has("A");
  p.send("use case", "A", "Transfers it to B", "transfer");
  p.gives("A");
};

/** What each use case sends, in the order that it does. */
export const SENDS: Record<string, (p: Pages) => void> = {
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
  "UC-15d": (p) => {
    p.has("A");
    p.given("A", "olderMarket", true);
    p.send("setup", "A", "Puts a token on sale on the older marketplace for 1 MANA", "list the old way");
    p.send("use case", "A", "Takes that listing down", "cancel");
  },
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
    p.send("use case", "A", "Accepts B's offer of 1 MANA", "take a listing or an offer");
    p.sold("A");
  }),
  "UC-18b": offeredBy("A", (p) => {
    p.given("B", "items", false);
    p.allows("B", "items");
    p.send("use case", "B", "Accepts A's offer of 1 MANA", "take a listing or an offer");
    p.sold("B");
  }),
  "UC-18e": (p) => {
    p.has("A");
    // To that amount whatever it was, and the offer that is accepted uses it up.
    p.send("setup", "B", "Lets the older bids contract take 1 MANA", "allow MANA");
    p.setsTo("B", "olderBids", false);
    p.send("setup", "B", "Offers 1 MANA for A's token on the older bids contract", "offer the old way");
    p.send("use case", "A", "Accepts that offer", "take an old offer");
    p.sold("A");
  },
  "UC-19a": offeredBy("B", listedBy("A", undefined, "2")),
  "UC-19b": offeredBy("B", (p) => {
    p.given("A", "items", true);
    p.spends("B");
  }),
  "UC-19c": offeredBy("A", (p) => {
    p.given("B", "items", true);
    p.given("A", "market", false);
  }),
  "UC-19f": offeredBy("B"),
  "UC-20a": (p) => {
    p.has("A");
    p.relayed("A", "Transfers a token to B", "relayed: transfer", `Moves that token to B. ${ONCE}`);
    p.gives("A");
  },
  "UC-20c": listedBy("A"),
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
  "UC-30a": (p) => p.claims(),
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
  "UC-33a": about("names", buysOne),
  "UC-33c": about("names", sendsOne),
  "UC-33e": about("names", listedBy("A", repricesOne)),
  "UC-43b": about("wearables", buysOne),
  "UC-43c": about("wearables", (p) => {
    p.has("A");
    p.given("A", p.sells, false);
    p.allows("A", p.sells, { relay: false });
    p.lists("A");
    repricesOne(p);
  }),
  "UC-43d": about("wearables", offeredBy("B", (p) => {
    p.given("A", p.sells, false);
    p.allows("A", p.sells, { relay: false });
    p.send("use case", "A", "Accepts B's offer of 1 MANA for its wearable", "take a listing or an offer");
    p.sold("A");
  })),
  "UC-43e": about("wearables", sendsOne),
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
export const WITH_ESTATES: readonly string[] = ["UC-25b", "UC-44d", "UC-44e"];
/** The same for the wearables on Sepolia. */
export const WITH_WEARABLES: readonly string[] = ["UC-43b", "UC-43c", "UC-43d", "UC-43e"];
/** The same for the NAMEs. */
export const WITH_NAMES: readonly string[] = ["UC-33a", "UC-33c", "UC-33e"];

/** What a kind of call costs, in POL or ETH. */
export const costOf = (gas: Gas, { gwei, how }: Price) => (GAS[gas][how === "usual" ? 0 : 1] * gwei) / 1e9;
/** The same for a transaction. One sent only if the relay refuses counts only at most. */
const costNow = (t: Sent, price: Price) => (t.spare && price.how === "usual" ? 0 : costOf(t.gas, price));
export const measured = (gas: Gas) => GAS[gas][2];

/** Follows the wallets through `cases`, in their order, and then puts the permissions back. `target`: what a top-up brings a
 * wallet up to. */
export function planOf(cases: Scenario[], start: Start, target: Record<Place["name"], Funds>, prices: Record<Place["name"], Price>): Entry[] {
  const now = structuredClone(start);
  const price = parseEther(PRICE);
  const entries = cases.map((s): Entry => {
    const send = SENDS[s.id];
    if (!send) throw new Error(`lib/plan.mts doesn't say what ${s.id} sends`);
    const on = networkOf(s) === "amoy" ? "Amoy" : "Sepolia";
    const at = now[on];
    const p = new Pages({ id: s.id, title: s.title, on, sends: [], signs: [], moves: [], cancels: [], stays: [] }, at, prices[on]);
    const before = structuredClone(at);
    const needs = (s.needs ?? TWO_OF_EACH)(price);
    const funds = (x: Who) => ({ to: "0x" as const, name: x, funds: { gas: parseEther(Math.max(at[x].gas, 0).toFixed(6)), mana: parseEther(at[x].mana.toFixed(6)) }, needs: needs[x === "A" ? "a" : "b"] });
    for (const t of planTopUps([funds("A"), funds("B")], target[on])) {
      const x = t.name as Who;
      const [gas, mana] = [Number(formatEther(t.gas)), Number(formatEther(t.mana))];
      if (gas) p.send("top-up", "the treasury", `Gives ${x} ${round(gas, 4)} ${on === "Amoy" ? "POL" : "ETH"}`, "send POL", { gives: { to: x, gas } });
      if (mana) {
        p.send("top-up", "the treasury", `Gives ${x} ${round(mana, 4)} test MANA`, "send MANA", { gives: { to: x, mana } });
        p.entry.moves.push({ from: "the treasury", to: x, mana });
      }
      at[x].gas += gas;
      at[x].mana = round(at[x].mana + mana);
    }
    try {
      send(p);
    } catch (e) {
      if (!(e instanceof Cant)) throw e;
      p.entry.cant = e.message;
      // Not started, so neither wallet gets anything for it.
      if (e instanceof Waits || (s.mayBeFreed && p.entry.sends.every((t) => t.part === "top-up"))) {
        Object.assign(at.A, before.A);
        Object.assign(at.B, before.B);
        p.entry.sends = [];
        p.entry.moves = [];
      }
    }
    p.tidies();
    return p.entry;
  });
  for (const on of ["Amoy", "Sepolia"] as const) {
    if (!entries.some((e) => e.on === on)) continue;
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
      if (gets) gets.gas += t.gives!.gas ?? 0;
      const [gas, mana] = [Math.max(0, payer.keeps - payer.gas), Math.max(0, -payer.mana)];
      if (gas < 1e-9 && mana < 1e-9) continue;
      const was = short.get(t.paidBy);
      short.set(t.paidBy, { who: t.paidBy, at: was?.at ?? e.id, gas: Math.max(gas, was?.gas ?? 0), mana: Math.max(mana, was?.mana ?? 0) });
    }
  }
  return [...short.values()];
}
export const relayCalls = (entries: Entry[], x: Who) => entries.flatMap((e) => e.sends).filter((t) => t.by === x && t.paidBy === "the relay").length;
