// The Shop's scenarios: what A and B do in each, and how each result is checked on chain and in the Shop. scenario.mts signs
// both in, funds them and records the evidence. Each one brings what it needs, so an earlier run's leftovers change nothing.
import { encodeFunctionData, erc20Abi, erc721Abi, formatEther, parseEther, type Hex } from "viem";
import { sentFromNow, type Actor } from "./actor.mts";
import { issued, manaSpentAt, mintsIn, named, permissionsOn, saleIn, succeeded, type Minted } from "./chain.mts";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MASKS, SEPOLIA_NAMES } from "./contracts.mts";
import { cents, centsDown, creditsOf, creditsOff } from "./credits.mts";
import { Held, Waiting, type Asks, type OnFailure, type Stops, type StepTools } from "./evidence.mts";
import type { ChainClient } from "./funding.mts";
import { watchAndReload } from "./watch.mts";
import { bellCount, bellRows, inbox, landArrived, linksTo, newNotice, storedAfter, type Expected, type Notice } from "./notifications.mts";
import { placeOf, type Place } from "./places.mts";
import { duration, type Part, type UseCase } from "./report.mts";
import { readsAfter, watchRpc } from "./rpc.mts";
import { acceptOffer, appears, buyButton, buyItem, buyTokenWithMana, cancelOffer, fillCart, idleToken, itemsAt, itemUrl, landReadTo, listToken, makeOffer, offersOn, ownerAction, payCart, priceIn, priceOf, removeListing, tokenRecord, tokenUrl, turnOffPermissions, type Item, type Method, type Priced, type Token } from "./shop.mts";
import { signedPost } from "./signed.mts";
import { barAfter, barVerdict, inBar, watchBar } from "./topbar.mts";
import { buysWithCredits } from "./stops.mts";

export const CHAIN_MS = 2 * 60_000;
export const INDEXED_MS = 5 * 60_000;
export const PAGE_MS = 60_000;
/** The site shows who owns a LAND or an Estate once 12 more blocks have come, and reads them every two minutes: up to four and a half in all. */
const LAND_MS = 8 * 60_000;
/** A notification of a sale waits for the chain's index; one of an offer comes at once. */
const NOTICE_MS = 5 * 60_000;
const STRAY_MS = 30_000;
/** How soon the top bar should show a purchase, and how long it is watched to tell when it did. */
const BAR_MS = 30_000;
const BAR_WATCH_MS = 60_000;
export const CART_ITEMS = 3;

export type Person = Actor & { worldGate?: Awaited<ReturnType<typeof import("./world-settlement.mts").protectWorldBuy>>; key: Hex; address: Hex };
/** `gas`: its wallets send, so what a use case starts from is really there. `known`: the notifications A and B already had,
 * and then each one the scenario has accounted for. `chain`: the testnet it runs on. */
export type Context = { notice?: {
  email: string;
  read(item: Item): ReturnType<typeof import("./signed.mts").readItemNotice>;
  clear(item: Item): Promise<number>;
}; creatorAddress?: Hex; /** What the Builder answers the test creator about its own `list`. */ creatorReads?: (list: "items" | "collections", search: string) => Promise<object>; worldLocal?: boolean; localPurchase?: import("./cancelled-gate.mts").Purchase; readonly purchaseGas?: bigint | undefined; parcels?: import("./email-cases.mts").Parcels; /** The paid rent of UC-30c, or its claim. */ rental?: { run: import("./email-rental.mts").RentalRun; listing(): { id?: string; state(): Promise<string> } | undefined; keep(record: import("./email-rental.mts").RentRecord): void }; expected?: import("./email-funds.mts").Holdings; walletA?: Hex; profile?: { dir: string; publish(metadata: unknown): Promise<string> }; changeEmail?: () => Promise<void>; grantsPort?: string; gas: boolean; a: Person; b: Person; /** Only in a use case that has a `third`. */ third?: Person; known: Set<string>; sites: string; chain: ChainClient; item: Item; price: string; topup: string };
export type Step = {
  name: string;
  part: Part;
  actor: string;
  onFailure?: OnFailure;
  /** What its wallet is asked in it, where a run that sends nothing ends. */
  stops?: Stops;
  /** All that its wallet is asked in it when it sends, if that isn't `stops` alone. */
  asks?: Asks;
  /** Nothing can run it yet: the scenario ends before it, blocked. */
  blocked?: true;
  /** It cleans up after the others, so it runs even when one of them ended the scenario. */
  always?: true;
  run(s: StepTools): Promise<string | void>;
};
export type Scenario = {
  id: string;
  /** The use case's number, which stays its own when others come or go. */
  uc: string;
  title: string;
  /** What each of them does. One with no role gets no window. */
  roles: { a?: string; b?: string };
  /** What a third wallet does, in a run that sends. It is the creator's, which pays for what it sends too. */
  third?: string;
  /** Who starts without having signed in. */
  signedOut?: ("a" | "b")[];
  /** The testnet it runs on; Amoy, unless it says so. */
  on?: Place;
  /** A is an account that signs in by email, with no wallet: its window starts signed in, unless it is `signedOut`. */
  email?: true;
  secondEmail?: true;
  claimOnly?: true;
  /** The attempt and the budget that it pays with, where one case takes two paid runs. */
  paidAs?: string;
  /** A is the wallet that made the creator's collections. */
  creator?: true;
  /** B is the wallet that sells in the other use cases, for a case that the usual B has already used up. */
  otherBuyer?: true;
  /** A is an account made for the run, with nothing in it. */
  newcomer?: boolean;
  /** What no other use case that names it can use at the same time. */
  shares?: string;
  /** Its windows leave no video: they go through a page that shows a private address. */
  unfilmed?: true;
  /** Start on Sepolia. Only the isolated local acceptance may reach a relay. */
  polygonFirst?: true;
  /** A separate run in headless Chrome with the Explorer's GPU settings. */
  inWorld?: true;
  worldLocal?: boolean;
  /** What it waits for. Its steps go as far as they can without it. */
  blocked?: string;
  /** What it leaves out or stands in for, on its report. */
  note?: string;
  /** What it stands in for only in a run that sends nothing. */
  staged?: string;
  /** It has something to send, so it runs with `--spend-gas` too: by itself, or with the other wallet's window open as well,
   * to do for real what is staged otherwise. */
  sends?: "alone" | "both";
  /** Results the testnets' site is known not to give. */
  missing?: UseCase["missing"];
  /** The MANA each wallet must hold before it, for items and offers at `price`. */
  needs?(price: bigint): { a?: bigint; b?: bigint };
  /**
   * The permissions A and B have given the Shop when it starts: none, so it asks for each one, or the ones the scenario
   * before it left on. Without it, either will do.
   */
  permissions?: "none" | "given";
  /** Uses the isolated Shop and its local copies of the contracts. */
  localOnly?: true;
  /** Why it can't run on this site yet, or null. `run`: whether it sends, and whose wallets it has. `third`: the creator's. */
  pending?(sites: string, run: { gas: boolean; a: Hex; b: Hex; third?: Hex }): Promise<string | null>;
  /** Whether one before it in a batch can free what `pending` waits for. */
  mayBeFreed?: true;
  steps(c: Context): Step[];
};

export const lower = (x: string) => x.toLowerCase();
const isLand = ({ contract }: Token) => [SEPOLIA_LAND, SEPOLIA_ESTATES].some((a) => a === lower(contract));

/** The Shop showing `x` as the token's owner. Until the site has read the chain up to where a LAND changed hands, the Shop has nothing to
 * be wrong about: the run waits for it, and then ends blocked. */
export async function shownAsOwner(c: Context, s: StepTools, token: Token, x: Person): Promise<void> {
  const shown = async () => ((await tokenRecord(c.sites, token))?.owner === lower(x.address) ? true : undefined);
  const what = `the Shop to show ${x.name} as the owner`;
  if (!isLand(token)) return void (await s.wait(what, shown, INDEXED_MS));
  await landsRead(c, s, Number(await c.chain.getBlockNumber()), x, shown);
  await s.wait(what, shown, PAGE_MS);
}
/** Waits until the site has read who owns each LAND up to `block`, by when `x` got one, or until `sooner` tells enough. A site
 * that says it is behind has failed nothing: the run is blocked. One that doesn't answer, or not as it should, has failed. */
async function landsRead(c: Context, s: Pick<StepTools, "wait">, block: number, x: Person, sooner: () => Promise<true | undefined> = async () => undefined): Promise<void> {
  let [read, broke]: [number | null | undefined, boolean] = [undefined, false];
  await s.wait(`the site to read who owns each LAND up to block ${block}`, async () => {
    // The time can run out while a request is on its way: only one that fails has broken.
    try {
      return (await sooner()) ?? ((read = await landReadTo(c.sites)) != null && read >= block ? true : undefined);
    } catch (e) {
      broke = true;
      throw e;
    }
  }, LAND_MS).catch((e) => {
    if (e instanceof Held || broke || read === undefined) throw e;
    throw new Waiting(`After ${duration(LAND_MS)}, the site had read who owns each LAND up to ${read === null ? "no block that it says" : `block ${read}`}, and ${x.name} got this one by block ${block}`);
  });
}
const mana = (wei: bigint) => `${formatEther(wei)} MANA`;

/** The `count` units that the purchase `buy` makes mints to A, and what it took out of A's MANA. */
export async function purchase(c: Context, s: StepTools, count: number, buy: () => Promise<void>, who = c.a, contract = c.item.contract): Promise<{ minted: Minted[]; spent: bigint }> {
  const sent = sentFromNow(who);
  await buy();
  const minted = await s.wait("the mint's receipt", async () => {
    const found = mintsIn(await succeeded(c.chain, sent()), contract, who.address);
    return found.length ? found : undefined;
  }, CHAIN_MS);
  if (minted.length !== count) throw new Error(`the purchase minted ${minted.length} tokens to ${who.name}, not ${count}`);
  await s.wait(`the Shop to know ${who.name} owns ${count === 1 ? "the token" : "every token"}`, async () => {
    const records = await Promise.all(minted.map((t) => tokenRecord(c.sites, t)));
    return records.every((r) => r?.owner === lower(who.address)) ? true : undefined;
  }, INDEXED_MS);
  const { spent } = await s.wait(`${who.name}'s balance at the purchase's block`, () => manaSpentAt(c.chain, who.address, minted[0]!.block), CHAIN_MS);
  return { minted, spent };
}

/** Throws unless `minted` is each of `items`, as many times as it is there. */
export function eachOf(minted: Pick<Minted, "contract" | "itemId">[], items: Item[]): void {
  const [got, wanted] = [minted, items].map((list) => list.map((i) => `${i.contract.toLowerCase()}:${i.itemId}`).sort().join());
  if (got !== wanted) throw new Error(`the purchase minted items ${minted.map((t) => t.itemId).join(", ")}, and it was of ${items.map((i) => i.itemId).join(", ")}`);
}

type Buy = () => Promise<void>;
/** `x`'s top bar through a purchase in MANA: `during` watches it while the purchase is made, and `step`, right after it, judges. */
export function topBar(c: Context, x: Person): { during(buy: Buy): Promise<void>; step: Step } {
  let bar: ReturnType<typeof watchBar>;
  let rpc: ReturnType<typeof watchRpc>;
  const balanceOf = { abi: erc20Abi, functionName: "balanceOf", args: [x.address] } as const;
  let done = 0;
  return {
    async during(buy) {
      bar = watchBar(x.page);
      rpc = watchRpc(x.page);
      await buy();
      done = Date.now();
    },
    step: {
      name: `The top bar shows ${x.name}'s new MANA without a reload`, part: "then",
      actor: x.name,
      onFailure: "aside",
      async run(s) {
        const token = placeOf(c.chain.chain.id).mana;
        const wanted = inBar(await c.chain.readContract({ address: token, ...balanceOf }));
        while (barAfter(bar.seen, done, wanted).ms === undefined && Date.now() < done + BAR_WATCH_MS) await x.page.waitForTimeout(500);
        bar.stop();
        rpc.stop();
        const data = lower(encodeFunctionData(balanceOf));
        readsAfter(rpc.asked, done, (r) => r.to === token && r.data === data, mana).forEach(s.note);
        return barVerdict(barAfter(bar.seen, done, wanted), wanted, BAR_MS, Date.now() - done);
      },
    },
  };
}

export async function buyOne(c: Context, s: StepTools, method: Method, during = (buy: Buy) => buy(), who = c.a, item = c.item, priced?: Priced): Promise<{ token: Minted; amount: string; detail: string }> {
  const price = parseEther(c.price);
  const asked = await priceOf(c.sites, item);
  if (asked !== price) throw new Error(`the item is on sale for ${asked === undefined ? "an unknown price" : mana(asked)}, not for ${c.price} MANA`);
  let amount!: string;
  const { minted: [token], spent } = await purchase(c, s, 1, () => during(async () => void (amount = await buyItem(who.page, c.sites, item, method, s, priced))), who, item.contract);
  if (token!.itemId !== item.itemId) throw new Error(`the purchase minted item ${token!.itemId}, not ${item.itemId}`);
  if (spent !== (method === "credits" ? 0n : price)) throw new Error(`the purchase was made with ${method === "credits" ? "Credits" : `a price of ${c.price} MANA`}, and ${who.name}'s MANA went down by ${formatEther(spent)}`);
  return { token: token!, amount, detail: `Paid ${method === "credits" ? `${amount} Credits` : mana(spent)} for token ${issued(token!)}` };
}

/** A token of the collection that A already holds, or a new one: the scenarios about offers and listings start from it. */
const hasToken = (c: Context, got: (t: Token) => void): Step => ({
  name: "A has a token to trade", part: "given",
  actor: "A",
  async run(s) {
    const held = await idleToken(c.sites, c.item.contract, c.a.address);
    if (held && (await offersOn(c.sites, held))?.length === 0) {
      got(held);
      await c.a.page.goto(tokenUrl(c.sites, held));
      await c.a.page.getByTestId("owner-resell").waitFor({ timeout: PAGE_MS });
      return `A already holds token ${issued(held)}, which isn't for sale`;
    }
    const { token, detail } = await buyOne(c, s, "mana");
    got(token);
    return detail;
  },
});

/** The Shop's API offering `token` at `wei`, or at nothing. */
export const listedAt = (c: Context, s: StepTools, token: Token, wei: bigint | null) =>
  s.wait(wei === null ? "the Shop to stop offering it" : `the Shop to offer it for ${mana(wei)}`, async () => {
    const now = await tokenRecord(c.sites, token);
    if (!now) return undefined;
    return (wei === null ? now.order === null : now.order?.status === "open" && now.order.price === String(wei)) ? true : undefined;
  }, INDEXED_MS);

const listStep = (c: Context, token: () => Token, asked?: (s: StepTools) => string): Step => ({
  name: "A puts it up for sale", part: "when",
  actor: "A",
  async run(s) {
    await ownerAction(c.a.page, c.sites, token(), "owner-resell", s);
    await listToken(c.a.page, c.price, s);
    await listedAt(c, s, token(), parseEther(c.price));
    return `On sale for ${c.price} MANA${asked ? `, ${asked(s)}` : ""}`;
  },
});

export type Sides = { from: Person; to: Person };
/** Who sells and who buys, when nothing else is said. */
const sides = (c: Context): Sides => ({ from: c.a, to: c.b });
/** The sale in `sent`'s receipts: the buyer paid exactly the price, and the seller received its share of it. */
export async function checkSale(c: Context, s: StepTools, token: Token, sent: () => Hex[], { from, to } = sides(c)): Promise<string> {
  const sale = await s.wait("the sale's receipt", async () => saleIn(await succeeded(c.chain, sent()), token, from.address, to.address, placeOf(c.chain.chain.id).mana), CHAIN_MS);
  const price = parseEther(c.price);
  if (sale.paid !== price) throw new Error(`${to.name} paid ${mana(sale.paid)}, not ${c.price}`);
  if (lower(token.contract) === SEPOLIA_MASKS && sale.received !== parseEther("0.975"))
    throw new Error(`A received ${mana(sale.received)} for the mask instead of 0.975 MANA after the fee`);
  // One cut comes out of the price: the creator's royalty, or the Marketplace's fee when nobody takes a royalty.
  if (sale.received <= 0n || sale.received > price) throw new Error(`${from.name} received ${mana(sale.received)} of a price of ${c.price}`);
  return `${to.name} paid ${mana(sale.paid)} and ${from.name} received ${formatEther(sale.received)}`;
}

/** Ownership after a sale or a transfer: on chain, in the Shop's data, on the token's page for both, and in the new owner's items. */
export const ownedAfter = (c: Context, token: () => Token, { from, to } = sides(c)): Step[] => [
  {
    name: `${to.name} owns it on chain`, part: "then",
    actor: "Chain",
    async run(s) {
      const { contract, tokenId } = token();
      await s.wait(`ownerOf to be ${to.name}`, async () => {
        const owner = await c.chain.readContract({ address: contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(tokenId)] }).catch(() => undefined);
        return owner && lower(owner) === lower(to.address) ? true : undefined;
      }, CHAIN_MS);
      return `ownerOf ${named(token())} is ${to.name}`;
    },
  },
  {
    name: `The Shop shows ${to.name} as its owner, with nothing on sale`, part: "then",
    actor: "A and B",
    async run(s) {
      await s.wait("the Shop to stop offering it", async () => ((await tokenRecord(c.sites, token()))?.order === null ? true : undefined), isLand(token()) ? LAND_MS : INDEXED_MS);
      await shownAsOwner(c, s, token(), to);
      await Promise.all([c.a, c.b].map((x) => x.page.goto(tokenUrl(c.sites, token()))));
      const land = isLand(token());
      await Promise.all([to.page.getByTestId(land ? "land-owner-actions" : "owner-resell").waitFor({ timeout: PAGE_MS }), land ? landNotForSale(from) : notForSale(from)]);
    },
  },
  {
    name: `${to.name} sees it in My items`, part: "then",
    actor: to.name,
    run: (s) => inMyItems(c, s, to, [token()]),
  },
];

/** The token's page, open in `x`'s window, as someone who can't buy it sees it. */
export async function notForSale(x: Person): Promise<void> {
  await x.page.getByTestId("detail-not-for-sale").waitFor({ timeout: PAGE_MS });
  if (await buyButton(x.page).isVisible()) throw new Error(`the token's page still offers ${x.name} to buy it`);
}

export async function landNotForSale(x: Person): Promise<void> {
  await x.page.getByTestId("land-not-for-sale").waitFor({ timeout: PAGE_MS });
  if (await x.page.getByTestId("land-buy").isVisible()) throw new Error(`the LAND's page still offers ${x.name} to buy it`);
}

/** The shelf of My items for what isn't a wearable, which is what it opens on. */
export const EMOTES = "?section=emotes";
const shelfOf = (t: Token) => (isLand(t) ? "?section=land" : lower(t.contract) === SEPOLIA_NAMES ? "?section=names" : "");
export async function inMyItems(c: Context, s: StepTools, x: Person, tokens: Token[], shelf = shelfOf(tokens[0]!)): Promise<void> {
  const tiles = tokens.map((t) => x.page.locator(`a[href$="/token/${t.contract}/${t.tokenId}"], a[href*="/token/${t.contract}/${t.tokenId}?"]`).first());
  await s.wait(`${tokens.length === 1 ? "the token" : "every token"} among ${x.name}'s items`, async () => {
    await x.page.goto(`${c.sites}/shop/my-items${shelf}`);
    return Promise.all(tiles.map((t) => t.waitFor({ timeout: 20_000 }))).then(() => true as const, () => undefined);
  }, INDEXED_MS);
  await tiles[0]!.scrollIntoViewIfNeeded();
}

const bellOf = (x: Person) => x.page.getByRole("button", { name: /^Notifications(,|$)/ }).first();
export const panelOf = (x: Person) => x.page.getByRole("dialog", { name: "Notifications" });
/** The desktop panel keeps focus on the bell and hides Close until it has keyboard focus. */
export async function dismissBell(x: Person): Promise<void> {
  const panel = panelOf(x);
  if (!await panel.isVisible()) return;
  await x.page.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden", timeout: 5_000 });
}

/** Opens the bell, and returns the list the page itself read. */
export async function opensBell(c: Context, x: Person, s: StepTools): Promise<(Notice & { read: boolean })[]> {
  const listed = x.page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/notifications/notifications" && r.ok(), { timeout: PAGE_MS });
  // Handled below; a page that fails first would leave it unheard.
  listed.catch(() => {});
  await x.page.goto(`${c.sites}/shop`);
  const { notifications } = (await (await listed).json()) as { notifications: (Notice & { read: boolean })[] };
  await bellOf(x).waitFor({ timeout: PAGE_MS });
  await s.shot("the bell, before opening it");
  await bellOf(x).click();
  await appears(x.page, s, panelOf(x));
  return notifications;
}

/** Match the row by its position in the page's reply. Earlier notifications can have the same words. */
export async function watchBell(x: Person, notice: Notice, s: StepTools, marked = false) {
  const { page } = x;
  const panel = panelOf(x);
  let reloaded = false;
  const readRow = async () => {
    const list = bellRows(page);
    const index = list.findIndex((n) => n.id === notice.id);
    if (index < 0) return { ok: false, shown: "the notification is missing from the page's list" };
    const row = panel.getByRole("listitem").nth(index);
    if (!await row.isVisible()) return { ok: false, shown: "no row in the panel" };
    const words = (await row.innerText()).replace(/\s+/g, " ");
    const matches = [notice.metadata.title, notice.metadata.description].every((part) => !part || words.includes(part.replace(/\s+/g, " ")));
    const unread = await row.getAttribute("data-unread") === "true";
    const button = await row.getByRole("button", { name: /^Mark as read/ }).isVisible();
    const stored = list[index]!.read;
    const ok = matches && unread === !marked && button === unread && (!marked || !reloaded || stored);
    const shown = [matches ? "the notification" : "different text", unread ? "unread" : "read", button ? "Mark as read" : "no read button", stored ? "stored read" : "stored unread"].join(", ");
    return { ok, shown };
  };
  const open = async () => {
    if (await panel.isVisible()) return;
    await bellOf(x).click({ timeout: PAGE_MS });
    await panel.waitFor({ timeout: PAGE_MS });
  };
  await page.bringToFront();
  const check = async () => {
    if (await page.evaluate(() => document.hidden)) await page.bringToFront();
    if (marked) {
      if (reloaded) await open();
      return readRow();
    }
    const label = await bellOf(x).evaluateAll((buttons) => buttons[0]?.getAttribute("aria-label") ?? "");
    return bellCount(bellRows(page), notice.id, label);
  };
  const failures = await watchAndReload({
    reload: (options) => {
      reloaded = true;
      return page.reload(options);
    },
  }, check, s, x.name + "'s bell", undefined, {
    settleMs: 80_000,
    async after(label) {
      if (marked) return;
      await open();
      const { ok, shown } = await readRow();
      await s.shot(label + " opened");
      if (!ok) throw new Error(label + " — " + shown);
    },
  });
  await dismissBell(x);
  if (failures.length) throw new Error(failures.join(". "));
}

/** The notification `x` gets: from the site's API, with how long it took, and then in the bell's panel. */
export const notified = (c: Context, x: Person, what: string, expected: () => Expected, ms = NOTICE_MS): Step => ({
  name: `${x.name} is notified: ${what}`, part: "then",
  actor: x.name,
  onFailure: "goes on",
  async run(s) {
    await x.page.bringToFront();
    const notice = await s.wait("the notification", async () => newNotice(await inbox(x.key, c.sites).catch(() => []), c.known, expected()), ms);
    c.known.add(notice.id);
    await watchBell(x, notice, s);
    const after = storedAfter(notice);
    return `“${notice.metadata.title}: ${notice.metadata.description}”, stored ${after < 1000 ? "at once" : `${duration(after)} after the event`}`;
  },
});
export const sold = (token: () => Token) => (): Expected => ({ type: "item_sold", about: (n) => linksTo(n, token()) });

export const accepted = (token: () => Token) => (): Expected => ({ type: "bid_accepted", about: (n) => linksTo(n, token()) });

/** On Ethereum the site also tells whoever gets a LAND or an Estate, however it came, once it has read that it did. */
export const landReceived = (c: Context, x: Person, land: () => Token): Step => notified(c, x, "it received the land", () => landArrived(land(), SEPOLIA_ESTATES), LAND_MS);

/** Waits for the notice that `x` got a LAND or an Estate, one that isn't in `known`, and takes it, so that no later step finds it.
 * Nothing for any other token. */
export async function hearsOfLand(c: Context, s: Pick<StepTools, "wait">, x: Person, token: Token, known: ReadonlySet<string> = c.known): Promise<void> {
  if (!isLand(token)) return;
  const { id } = await s.wait(`${x.name}'s notification that it got ${named(token)}`, async () => newNotice(await inbox(x.key, c.sites).catch(() => []), known, landArrived(token, SEPOLIA_ESTATES)), NOTICE_MS);
  c.known.add(id);
}

/** Waits until the site has read that `x` has its LAND or Estate back, after it went to `other`, and has told each of them once
 * that they got it. The next use case would start from the old owner, or find those notices. `known`: those from before it left. */
export async function siteCaughtUp(c: Context, s: StepTools, token: Token, x: Person, other: Person, known: ReadonlySet<string>): Promise<void> {
  // Its owner alone doesn't tell: the site may name `x` for not having read that it left.
  await landsRead(c, s, Number(await c.chain.getBlockNumber({ cacheTime: 0 })), x);
  await shownAsOwner(c, s, token, x);
  for (const p of [other, x]) await hearsOfLand(c, s, p, token, known);
}

/** After every scenario: neither A nor B was told of anything the scenario didn't expect. */
export const nothingElse = (c: Context): Step => ({
  name: "Nobody gets any other notification", part: "then",
  actor: "A and B",
  onFailure: "goes on",
  async run(s) {
    // One about a sale comes when the chain's index gets to it, so a stray one would be late too.
    await new Promise((done) => setTimeout(done, STRAY_MS));
    const inboxes = await s.wait("both inboxes", () => Promise.all([c.a, c.b].map(async (x) => ({ x, notices: await inbox(x.key, c.sites) }))).catch(() => undefined), PAGE_MS);
    const extra = inboxes.flatMap(({ x, notices }) => notices.filter((n) => !c.known.has(n.id)).map((n) => `${x.name} got “${n.metadata.title}: ${n.metadata.description}” (${n.type})`));
    if (extra.length) throw new Error(extra.join("; "));
    return `Read ${duration(STRAY_MS)} after the step before`;
  },
});

export const givenBy = (c: Context, x: Person) => permissionsOn(c.chain, x.address, c.item.contract as Hex);

/** Turns off in the Shop's Settings every permission `x` gave, until the chain holds none. `stuck`: the ones the page went on showing. */
export async function turnOff(c: Context, s: StepTools, x: Person): Promise<{ told: string; stuck: string[] }> {
  const { off, stuck } = await turnOffPermissions(x.page, c.sites, (await givenBy(c, x)).length, s);
  await s.wait("the chain to hold none of them", async () => ((await givenBy(c, x).catch(() => null))?.length === 0 ? true : undefined), CHAIN_MS);
  return { told: off.length ? `Turned off ${off.length}: ${off.join("; ")}` : "None was on", stuck };
}

/** After the scenarios that use them, so the next one is asked for each permission again. */
export const permissionsOff = (c: Context, x: Person): Step => ({
  name: `${x.name} turns off their permissions in Settings`, part: "after",
  actor: x.name,
  onFailure: "aside",
  async run(s) {
    const { told, stuck } = await turnOff(c, s, x);
    if (stuck.length) throw new Error(`the page went on showing ${stuck.length} of them as on, until a reload: ${stuck.join("; ")}. The chain holds none`);
    return told;
  },
});

/** The permissions a scenario says it starts with, as the chain has them. */
export function permissionsAtStart(c: Context, wanted: Scenario["permissions"]): Step[] {
  if (wanted === "none") {
    return [{
      name: "A and B have given the Shop no permission", part: "given",
      actor: "A and B",
      async run(s) {
        // A run that stopped halfway can have left some on.
        for (const x of [c.a, c.b]) if ((await givenBy(c, x)).length) s.note(`${x.name} had some on. ${(await turnOff(c, s, x)).told}`);
      },
    }];
  }
  if (wanted !== "given") return [];
  return [{
    name: "A and B already gave the Shop their permissions", part: "given",
    actor: "A and B",
    async run() {
      const [a, b] = await Promise.all([c.a, c.b].map((x) => givenBy(c, x)));
      const count = (list: string[], what: string) => list.filter((p) => p.startsWith(what)).length;
      const has = `A: MANA for ${count(a!, "MANA")} contracts and its items for ${count(a!, "items")}. B: MANA for ${count(b!, "MANA")}.`;
      if (!count(a!, "MANA") || !count(a!, "items") || !count(b!, "MANA")) throw new Error(`run it right after the scenario that gives them. ${has}`);
      return has;
    },
  }];
}

/** The Shop's API holding an open offer of `x`'s on `token` for `price` MANA. */
export const holdsOffer = (c: Context, s: StepTools, x: Person, token: Token, price: string) =>
  s.wait(`the Shop to hold ${x.name}'s offer`, async () => ((await offersOn(c.sites, token))?.some((o) => lower(o.bidder) === lower(x.address) && o.price === String(parseEther(price))) ? true : undefined), INDEXED_MS);
/** The owner's notification of an offer of `price` made after `from`. It names no token: it is told by its price and its time. */
export const offerOf = (price: string, from: number): Expected => ({ type: "bid_received", about: (n) => n.metadata.price === String(parseEther(price)) && Number(n.timestamp) >= from });
export const offerNotice = (c: Context, owner: Person, price: string, from: () => number): Step =>
  notified(c, owner, "an offer on the token", () => offerOf(price, from()));
/** Now, for the site's clock, which can differ a little from this one. */
export const aboutNow = () => Date.now() - 10_000;
/** B's offer on the token, and A's notification of it. */
function offerSteps(c: Context, token: () => Token): Step[] {
  let from = 0;
  return [
    {
      name: "B makes an offer on it", part: "when",
      actor: "B",
      async run(s) {
        from = aboutNow();
        await makeOffer(c.b.page, c.sites, token(), c.price, s);
        await holdsOffer(c, s, c.b, token(), c.price);
        return `B offers ${c.price} MANA`;
      },
    },
    offerNotice(c, c.a, c.price, () => from),
  ];
}

export const noOffersLeft = (c: Context, s: StepTools, token: Token) =>
  s.wait("the Shop to hold no open offer on it", async () => ((await offersOn(c.sites, token))?.length === 0 ? true : undefined), INDEXED_MS);

/** The creator is none of the run's wallets, so its bell isn't read. */
export const CREATOR_NOTICE = [{ what: "The item's creator is notified: an item sold", why: "The site tells creators of these sales on Polygon's mainnet only" }];

/** `first`: the wallets have given no permission yet, so each action asks for one. The other time none may. */
const resale = (first: boolean): Scenario => ({
  id: first ? "resale-mana" : "resale-mana-again",
  uc: first ? "J-01" : "J-02",
  title: first ? "Resale paid in MANA, first time: the Shop asks for each permission" : "Resale paid in MANA, already authorized: no permission asked",
  roles: { a: "buys from the creator, then sells", b: "buys from A" },
  permissions: first ? "none" : "given",
  missing: CREATOR_NOTICE,
  needs: (price) => ({ a: price, b: price }),
  steps(c) {
    let token!: Token;
    const asked = (s: StepTools) => {
      if (s.permissions() !== (first ? 1 : 0)) throw new Error(`the Shop asked for ${s.permissions()} permissions, not ${first ? "one" : "none"}`);
      return first ? "after giving a permission" : "with no permission asked";
    };
    const [bought, resold] = [topBar(c, c.a), topBar(c, c.b)];
    return [
      {
        name: "A buys an item from its creator", part: "when",
        actor: "A",
        async run(s) {
          const { token: minted, detail } = await buyOne(c, s, "mana", bought.during);
          token = minted;
          return `${detail}, ${asked(s)}`;
        },
      },
      bought.step,
      listStep(c, () => token, asked),
      {
        name: "B buys it from the token's page", part: "when",
        actor: "B",
        async run(s) {
          const sent = sentFromNow(c.b);
          await resold.during(() => buyTokenWithMana(c.b.page, c.sites, token, c.price, s));
          return `${await checkSale(c, s, token, sent)}, ${asked(s)}`;
        },
      },
      resold.step,
      ...ownedAfter(c, () => token),
      notified(c, c.a, "the token sold", sold(() => token)),
    ];
  },
});

/** `x` has Credits to spend: the site's mock card gives it some, at no charge, when it has few. */
export const hasCredits = (c: Context, x: Person, got: (credits: number) => void = () => {}): Step => ({
  name: `${x.name} has test Credits`, part: "given",
  actor: x.name,
  async run(s) {
    const balance = () => creditsOf(x.key, x.address, c.sites);
    let credits = await balance();
    if (credits < Number(c.topup) / 2) {
      await signedPost(x.key, `${c.sites}/credits/topup/mock-card`, { credits: c.topup });
      s.note(`The mock card gave ${x.name} ${c.topup} Credits`);
      credits = await balance();
    }
    got(credits);
    await x.page.goto(itemUrl(c.sites, c.item));
    await x.page.getByTestId("navbar-credits").first().waitFor({ timeout: PAGE_MS });
    return `${x.name} holds ${credits} Credits`;
  },
});
/** The Credits of `x` went down from what it `had` by exactly the `price`. */
export const creditsDown = (c: Context, x: Person, had: () => number, price: () => number): Step => ({
  name: `${x.name}'s Credits went down by the price`, part: "then",
  actor: x.name,
  async run(s) {
    const { left } = await s.wait(`${x.name}'s Credits to go down`, async () => {
      const left = await creditsOf(x.key, x.address, c.sites).catch(() => had());
      return left < had() ? { left } : undefined;
    }, INDEXED_MS);
    if (centsDown(had(), left) !== cents(price())) throw new Error(`${x.name}'s Credits went from ${had()} to ${left}, and the price was ${price()}`);
    return `From ${had()} to ${left}`;
  },
});

const credits: Scenario = {
  id: "credits-purchase",
  uc: "J-03",
  title: "Item bought from its creator with Credits",
  roles: { a: "buys with Credits", b: "watches" },
  missing: CREATOR_NOTICE,
  pending: creditsOff,
  steps(c) {
    let had = NaN;
    let price = NaN;
    let bought!: Awaited<ReturnType<typeof buyOne>>;
    return [
      hasCredits(c, c.a, (n) => (had = n)),
      {
        name: "A buys an item from its creator with Credits", part: "when",
        actor: "A",
        asks: [(asked) => buysWithCredits(c.a.address, [{ item: c.item, price: c.price }], () => price)(asked)],
        async run(s) {
          bought = await buyOne(c, s, "credits", undefined, undefined, undefined, (amount) => (price = priceIn(amount)));
          return bought.detail;
        },
      },
      creditsDown(c, c.a, () => had, () => price),
      { name: "A sees it in My items", part: "then", actor: "A", run: (s) => inMyItems(c, s, c.a, [bought.token]) },
    ];
  },
};

const offerAccepted: Scenario = {
  id: "offer-accepted",
  uc: "J-07",
  title: "Offer accepted",
  roles: { a: "owns the token and accepts", b: "makes the offer" },
  needs: (price) => ({ a: price, b: price }),
  steps(c) {
    let token!: Token;
    return [
      hasToken(c, (t) => (token = t)),
      ...offerSteps(c, () => token),
      {
        name: "A accepts the offer", part: "when",
        actor: "A",
        async run(s) {
          const sent = sentFromNow(c.a);
          await acceptOffer(c.a.page, c.sites, token, c.price, s);
          return checkSale(c, s, token, sent);
        },
      },
      ...ownedAfter(c, () => token),
      notified(c, c.a, "the token sold", sold(() => token)),
      notified(c, c.b, "the offer was accepted", accepted(() => token)),
      { name: "No offer is left on it", part: "then", actor: "Shop", run: (s) => noOffersLeft(c, s, token).then(() => undefined) },
    ];
  },
};

const offerCancelled: Scenario = {
  id: "offer-cancelled",
  uc: "J-05",
  title: "Offer cancelled by its bidder",
  note: "The Shop has no way for an owner to reject an offer: they can only leave it or archive it. This scenario stands in for a rejection, with the bidder cancelling.",
  roles: { a: "owns the token", b: "makes the offer and cancels it" },
  needs: (price) => ({ a: price, b: price }),
  steps(c) {
    let token!: Token;
    return [
      hasToken(c, (t) => (token = t)),
      ...offerSteps(c, () => token),
      {
        name: "B cancels the offer", part: "when",
        actor: "B",
        async run(s) {
          await cancelOffer(c.b.page, c.sites, token, s);
          await noOffersLeft(c, s, token);
        },
      },
      {
        name: "A has no offer to accept, and still owns the token", part: "then",
        actor: "A",
        async run(s) {
          await c.a.page.goto(`${tokenUrl(c.sites, token)}/bids`);
          await c.a.page.getByTestId("shop-empty").waitFor({ timeout: PAGE_MS });
          if (await c.a.page.getByRole("button", { name: /^Accept$/ }).count()) throw new Error("the token's offers still let A accept one");
          const owner = await c.chain.readContract({ address: token.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)] });
          if (lower(owner) !== lower(c.a.address)) throw new Error("A no longer owns the token");
          return `ownerOf token ${issued(token)} is A`;
        },
      },
    ];
  },
};

const listingChanged: Scenario = {
  id: "listing-changed",
  uc: "J-06",
  title: "Listing repriced, then taken down",
  roles: { a: "sells, changes the price and takes it down", b: "looks at the token" },
  needs: (price) => ({ a: price }),
  steps(c) {
    let token!: Token;
    const higher = formatEther(parseEther(c.price) * 2n);
    return [
      hasToken(c, (t) => (token = t)),
      listStep(c, () => token),
      {
        name: "A changes the price", part: "when",
        actor: "A",
        async run(s) {
          await ownerAction(c.a.page, c.sites, token, "owner-edit-price", s);
          await listToken(c.a.page, higher, s);
          await listedAt(c, s, token, parseEther(higher));
          return `From ${c.price} to ${higher} MANA`;
        },
      },
      {
        name: "B sees the new price", part: "then",
        actor: "B",
        async run() {
          await c.b.page.goto(tokenUrl(c.sites, token));
          await buyButton(c.b.page).waitFor({ timeout: PAGE_MS });
          const shown = (await c.b.page.getByTestId("item-price").first().innerText()).replace(/\s+/g, " ").trim();
          if (shown.match(/\d[\d.,]*/)?.[0] !== higher) throw new Error(`the token's page shows a price of “${shown}”, not ${higher} MANA`);
        },
      },
      {
        name: "A takes it down", part: "when",
        actor: "A",
        async run(s) {
          await ownerAction(c.a.page, c.sites, token, "owner-remove", s);
          await removeListing(c.a.page, s);
          await listedAt(c, s, token, null);
        },
      },
      {
        name: "B can no longer buy it", part: "then",
        actor: "B",
        async run() {
          await c.b.page.goto(tokenUrl(c.sites, token));
          await notForSale(c.b);
        },
      },
    ];
  },
};

const cart: Scenario = {
  id: "cart",
  uc: "J-04",
  title: `Cart with ${CART_ITEMS} items, paid at once`,
  roles: { a: "fills the cart and pays", b: "watches" },
  permissions: "none",
  missing: CREATOR_NOTICE,
  needs: (price) => ({ a: price * BigInt(CART_ITEMS) }),
  steps(c) {
    let items!: Item[];
    let minted!: Minted[];
    const paid = topBar(c, c.a);
    return [
      {
        name: `A puts ${CART_ITEMS} items in the cart`, part: "when",
        actor: "A",
        async run(s) {
          items = await itemsAt(c.sites, c.item.contract, parseEther(c.price), CART_ITEMS);
          await fillCart(c.a.page, c.sites, items, s);
          return `Items ${items.map((i) => i.itemId).join(", ")} of the collection`;
        },
      },
      {
        name: "A pays for all of them at once", part: "when",
        actor: "A",
        async run(s) {
          const bought = await purchase(c, s, CART_ITEMS, () => paid.during(async () => void (await payCart(c.a.page, "mana", s))));
          minted = bought.minted;
          const total = parseEther(c.price) * BigInt(CART_ITEMS);
          if (new Set(minted.map((t) => t.hash)).size !== 1) throw new Error("the cart was paid in more than one transaction");
          eachOf(minted, items);
          if (bought.spent !== total) throw new Error(`A paid ${mana(bought.spent)}, not ${formatEther(total)}`);
          return `Paid ${mana(bought.spent)} in one transaction`;
        },
      },
      paid.step,
      { name: "A sees them in My items", part: "then", actor: "A", run: (s) => inMyItems(c, s, c.a, minted) },
    ];
  },
};

/** The steps of a scenario to read, which need no open window. `gas`: the ones of a run that sends. */
export const onPaper = ({ steps }: Scenario, gas = false): Step[] => steps({ gas, a: { name: "A" }, b: { name: "B" }, third: { name: "C" }, price: "1", item: {} } as Context);
/** Whether not even its first step can run yet. */
export const startsBlocked = (scenario: Scenario, gas = false): boolean => onPaper(scenario, gas)[0]?.blocked ?? false;
/** The use case of a scenario that did not run. */
export const useCaseOf = (scenario: Scenario, gas = false): UseCase => {
  const { uc, title, missing } = scenario;
  return { uc, title, ...(missing ? { missing } : {}), planned: onPaper(scenario, gas).map(({ name, part }) => ({ name, part })) };
};

/** In the order `all` runs them: the resale again right after the first, and the cart leaves A the tokens that the last three trade with. */
export const SCENARIOS: readonly Scenario[] = [resale(true), resale(false), credits, cart, offerCancelled, listingChanged, offerAccepted];
