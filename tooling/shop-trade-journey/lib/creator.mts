// What a creator does with its own collections in My store and in Create, and what a buyer sees of it. The use cases find the
// collections by the wallet of their creator and by the names that `collections.mts` gives them.
import { concatHex, encodeFunctionData, padHex, parseEther, parseAbi, size, toHex, type Hex } from "viem";
import { RELAY_MS } from "./actor.mts";
import { CALLS } from "./asked.mts";
import { checkPost, envelope } from "./polygon-relay.mts";
import type { Request } from "playwright-core";
import { guarded, visitTab } from "./browser.mts";
import { observers, closeObserver, readOnly } from "./timing-views.mts";
import { closeResult, observe, watchAndReload } from "./watch.mts";
import { CREATOR } from "./case.mts";
import { rowOf, type NewCollection } from "./create.mts";
import { LATE_MS, oneStoreCancellation, opensSalesTo } from "./direct.mts";
import { opensSales, sellsNew } from "./stops.mts";
import { Waiting, type Stops, type StepTools } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { INDEXED_MS, PAGE_MS, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { appears, buyButton, catalogue, figure, itemUrl, text, type Item } from "./shop.mts";

export const HATS = "E2E Hats";
export const KEPT = "E2E Hats Kept";
/** Those of the first collection, and the one of the second, which the Shop was never let to sell. */
export const [ON_SALE, OFF_SALE, FOR_DISCOUNTS, EMOTE, NEVER] = ["Hat on sale", "Hat not on sale", "Hat for discounts", "Emote not on sale", "Hat never on sale"];
export function creatorCollections(local: boolean): NewCollection[] {
  const items = [{ name: ON_SALE!, credits: 1 }, { name: OFF_SALE! }, { name: FOR_DISCOUNTS!, credits: 10 }];
  return [
    { name: HATS, items: local ? [...items, { name: EMOTE!, emote: true }] : items },
    { name: KEPT, items: [{ name: NEVER! }] },
  ];
}

/** What the discounted one costs, in Credits, and what is taken off it. */
export const [FULL, PCT, REDUCED] = [10, 20, 8];

export type Made = Item & { name: string; category?: string; available: number; listed?: boolean; trade?: string | null; currency?: string | null; price?: string };
/** The items of `creator` that the Shop has. */
export const madeBy = async (sites: string, creator: Hex): Promise<Made[]> =>
  (await catalogue(sites, `creator=${creator.toLowerCase()}&network=${AMOY.network}&first=100`)).map((r) => ({ contract: r.contractAddress.toLowerCase(), itemId: r.itemId, name: r.name, category: r.category, available: r.available,
    listed: r.isOnSale, trade: r.tradeId, currency: r.priceCurrency, price: r.price }));
/** Its item called `name`, of which there has to be one alone: the name is all that tells it from the others. */
export function called(items: Made[], name: string): Made {
  const [found, another] = items.filter((i) => i.name === name);
  if (!found || another) throw new Error(`the creator has ${found ? "more than one item" : "no item"} called “${name}”`);
  return found;
}
/** What every use case of a creator has: A is the creator, and has these items with copies left. */
export const asCreator = (...names: string[]): Pick<Scenario, "creator" | "needs" | "pending" | "sends"> => ({
  creator: true, sends: "both",
  // It is paid with nobody's MANA.
  needs: () => ({}),
  pending: async (sites, { third }) => {
    if (!third) return "the creator's wallet: E2E_CREATOR_KEY isn't set";
    const items = await madeBy(sites, third);
    return names.every((name) => items.some((i) => i.name === name && i.available > 0)) ? null : CREATOR;
  },
});
export const finds = (c: Context, name: string, got: (i: Made) => void, collection = HATS): Step => ({
  name: `A created “${name}”, in “${collection}”`, part: "given",
  actor: "Chain",
  async run() {
    const items = await madeBy(c.sites, c.a.address);
    const item = called(items, name);
    if (collection === HATS && name !== OFF_SALE && (name !== ON_SALE || c.gas) && item.contract !== called(items, OFF_SALE!).contract)
      throw new Error("The requested item belongs to a different collection");
    got(item);
    return `Item ${item.itemId}, with ${item.available} left`;
  },
});

const MINTERS = parseAbi(["function globalMinters(address) view returns (bool)", "function name() view returns (string)", "function creator() view returns (address)"]);
export const sellsIn = (c: Pick<Context, "chain">, collection: string): Promise<boolean> =>
  c.chain.readContract({ address: collection as Hex, abi: MINTERS, functionName: "globalMinters", args: [AMOY.marketplace] });
export const usesHats = (id: string) => ["UC-02f", "UC-05c", "UC-05f", "UC-22b", "UC-22c", "UC-22d", "UC-22e", "UC-22f", "UC-23a", "UC-23b", "UC-24a", "UC-24b", "UC-24c"].includes(id);
export const PREPARE = "prepare-hats";
export type HatsState = { enabled: boolean; discount: boolean; own: boolean };

export function hatsSelection(names: string[], filtered: boolean, gasOrPlan: boolean) {
  if (!names.includes(PREPARE)) return false;
  if (names.length !== 1 || filtered || !gasOrPlan) throw new Error("Name prepare-hats alone with --plan or --spend-gas");
  return true;
}

export function listingAction(item: Made, credits: number, prepare: boolean) {
  const price = String(BigInt(credits) * parseEther("0.1"));
  if (item.listed && item.trade && item.currency === "USD" && item.price === price) return "keep";
  if (prepare && item.listed === false && !item.trade) return "list";
  throw new Waiting("“" + item.name + "” needs an open listing at the full price of " + credits + (credits === 1 ? " Credit" : " Credits"));
}

export async function readHats(sites: string, creator: Hex, chain: Context["chain"], prepare: boolean) {
  const items = await madeBy(sites, creator);
  function seed(name: string) {
    const found = items.filter(item => item.name === name);
    if (found.length !== 1 || !(found[0]!.available > 0)) throw new Waiting("The creator needs one “" + name + "” with copies left");
    return found[0]!;
  }
  const own = seed(ON_SALE!), discount = seed(FOR_DISCOUNTS!);
  if (own.contract !== discount.contract || own.itemId === discount.itemId) throw new Waiting("Both hats must be distinct items in E2E Hats");
  const address = own.contract as Hex;
  const [name, owner, enabled] = await Promise.all([
    chain.readContract({ address, abi: MINTERS, functionName: "name" }),
    chain.readContract({ address, abi: MINTERS, functionName: "creator" }),
    sellsIn({ chain }, address),
  ]);
  if (name !== HATS || owner.toLowerCase() !== creator.toLowerCase()) throw new Waiting("A must be the creator of E2E Hats");
  if (!enabled && !prepare) throw new Waiting("The marketplace needs permission to sell E2E Hats");
  const state = { enabled, own: listingAction(own, 1, prepare) === "keep", discount: listingAction(discount, FULL, prepare) === "keep" };
  if (!enabled && state.own) throw new Waiting("Hat on sale already has a listing, but the marketplace has no permission. No listing was replaced");
  return { state, own, discount, items };
}

/** Identify the wearable by the creator's verified collection and its distinct catalogue entry. */
export async function notificationHat(sites: string, creator: Hex, chain: Context["chain"]) {
  if (chain.chain.id !== AMOY.chain.id || await chain.getChainId() !== AMOY.chain.id)
    throw new Error("Expected the Amoy collection");
  const { items, own, discount } = await readHats(sites, creator, chain, false);
  const item = called(items, OFF_SALE!);
  if (item.contract !== own.contract || item.itemId === own.itemId || item.itemId === discount.itemId ||
      items.filter(i => i.contract === item.contract && i.itemId === item.itemId).length !== 1 ||
      item.category !== "wearable" || !(item.available > 0) || item.listed !== false || item.trade)
    throw new Error("Expected the unlisted wearable in the dedicated collection");
  return item;
}

export async function hatsBlocked(id: string, sites: string, creator: Hex | undefined, chain: Context["chain"]) {
  if (!usesHats(id) && id !== PREPARE) return null;
  if (id === "UC-22b" || id === "UC-23a" || id === "UC-23b") {
    const flag = "dapps-offchain-public-item-orders";
    const reply = await fetch(sites + "/internal/feature-flags?app=dapps&variants=1", { signal: AbortSignal.timeout(20_000) });
    if (!reply.ok) {
      await reply.body?.cancel();
      throw new Error("Could not check the Create switch " + flag);
    }
    const { flags } = await reply.json() as { flags?: Record<string, unknown> };
    if (flags?.[flag] !== true) return "Create needs " + flag + " turned on to show Sale Status";
  }
  if (!creator) return "the creator's wallet";
  try {
    const { items, own, discount } = await readHats(sites, creator, chain, id === PREPARE);
    if (id === "UC-22f") {
      const used = new Set([own.itemId, discount.itemId]);
      for (const [name, category] of [[OFF_SALE, "wearable"], [EMOTE, "emote"]] as const) {
        const matches = items.filter(i => i.name === name);
        const item = matches[0];
        if (matches.length !== 1 || !item || item.contract !== own.contract || item.category !== category ||
            used.has(item.itemId) || !(item.available > 0) || item.listed !== false || item.trade)
          return `The creator needs one unlisted ${category} named “${name}” with copies left in ${HATS}, approved by a curator`;
        used.add(item.itemId);
      }
    }
    return null;
  } catch (e) {
    if (e instanceof Waiting) return e.message;
    throw e;
  }
}

export function requireListing(item: Made) {
  if (!item.listed || !item.trade) throw new Waiting("“" + item.name + "” needs an open marketplace listing");
}

export function withHats(scenario: Scenario): Scenario {
  if (!usesHats(scenario.id)) return scenario;
  return { ...scenario, steps(c) {
    const steps = scenario.steps(c);
    return [{
      name: "The marketplace can sell E2E Hats. Hat on sale is listed at 1 Credit and Hat for discounts at 10 Credits",
      actor: "Chain", part: "given", blocked: steps[0]?.blocked,
      async run() {
        const why = await hatsBlocked(scenario.id, c.sites, scenario.email ? c.creatorAddress : c.a.address, c.chain);
        if (why) throw new Waiting(why);
        return "Both listings stay open";
      },
    }, ...steps];
  } };
}

function prepareHat(c: Context, key: "own" | "discount"): Step {
  const first = key === "own";
  const credits = first ? 1 : FULL;
  let item: Made | undefined, enable = false, allowed = false, signed = false;
  return {
    name: first ? "In My store, A lists Hat on sale at 1 Credit if missing, using Enable & put on sale if needed" :
      "In My store, A lists Hat for discounts at 10 Credits if missing. Both listings and the permission stay",
    actor: "A", part: "when",
    asks: [{ maybe: asked => {
      if (!item || !enable || asked.by?.from.toLowerCase() !== c.a.address.toLowerCase() || !asked.what.endsWith("with a signature"))
        throw new Error("Unexpected permission request");
      const result = opensSales(item.contract)(asked);
      allowed = true;
      return result;
    } }, { maybe: asked => {
      if (!item || (enable && !allowed) || asked.by?.from.toLowerCase() !== c.a.address.toLowerCase()) throw new Error("Unexpected listing request");
      const result = sellsNew(item, credits, item.available)(asked);
      signed = true;
      return result;
    } }],
    async run(s) {
      if (!c.gas) throw new Waiting("Preparing the collection requires --spend-gas");
      const read = () => readHats(c.sites, c.a.address, c.chain, true);
      const before = await read();
      if (!first && (!before.state.own || !before.state.enabled)) throw new Waiting("The first listing and its permission are required");
      if (before.state[key]) return "Already listed at the requested price. Nothing sent";
      const target = before[key];
      enable = !before.state.enabled;
      const calls = c.a.relayed.length;
      item = target;
      let detail: string;
      try {
        detail = await listsInStore(c, s, { name: target.name, credits, first: enable });
      } finally {
        item = undefined;
      }
      const hash = enable && await c.a.relayed[calls];
      if (!signed || allowed !== enable || c.a.relayed.length !== calls + Number(enable) ||
          (enable && (!hash || hash === "none"))) throw new Error("Unexpected My store signatures or relay calls");
      if (enable) s.permission();
      await s.wait("the permission and listing in the Shop", async () => {
        const after = await read();
        if (after[key].contract !== target.contract || after[key].itemId !== target.itemId) throw new Error("The item changed during listing");
        return after.state.enabled && after.state[key] && after.state.own || undefined;
      }, INDEXED_MS);
      return detail;
    },
  };
}

export const PREPARE_HATS: Scenario = {
  id: PREPARE, uc: PREPARE, title: "Prepare E2E Hats in My store", roles: { a: "prepares its collection" },
  ...asCreator(ON_SALE!, FOR_DISCOUNTS!), sends: "alone", unfilmed: true,
  steps: c => [prepareHat(c, "own"), prepareHat(c, "discount")],
};

/** Remember only the dedicated collection that this run found disabled and then enabled. */
export function firstSale(c: Context) {
  let off: Hex | undefined, signed: Hex | undefined, first = 0, replies = 0;
  let restoring = false;
  const { a, chain } = c;
  const check = async (item: Made) => {
    const address = item.contract as Hex;
    const [name, creator, enabled] = await Promise.all([
      chain.readContract({ address, abi: MINTERS, functionName: "name" }),
      chain.readContract({ address, abi: MINTERS, functionName: "creator" }),
      sellsIn(c, address),
    ]);
    if (name !== KEPT || creator.toLowerCase() !== a.address.toLowerCase()) throw new Error("Expected A's dedicated collection");
    if (enabled !== false) throw new Error("The marketplace must have no permission at the start");
    if (!c.gas || a.wallet.holds) return;
    if (a.wallet.signedMeta || chain.chain.id !== AMOY.chain.id) throw new Error("Expected an isolated Amoy wallet");
    off = address;
    first = a.relayed.length;
    replies = a.relay.length;
    a.wallet.signedMeta = (to, call, signature, _nonce, split) => {
      const enable = encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[AMOY.marketplace], [true]] });
      if (!split || signed || to.toLowerCase() !== address.toLowerCase() || call.toLowerCase() !== enable)
        throw new Error("Unexpected collection permission");
      signed = envelope(a.address, call, signature, split);
    };
  };
  const restore: Step = {
    name: "The Shop can't sell the collection's items again, as before", part: "after", always: true,
    actor: "Chain", onFailure: "goes on",
    async run() {
      if (!off || restoring || (!signed && a.relayed.length === first)) return "No permission to restore";
      const address = off;
      const reconcile = new Error("Reconcile the enable of the collection before changing its permission");
      if (!signed || a.relayed.length !== first + 1) throw reconcile;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answered = await Promise.race([a.relayed[first]!, new Promise<null>(resolve => {
        timer = setTimeout(resolve, RELAY_MS, null);
      })]).finally(() => clearTimeout(timer));
      // A 504 can name the transaction. It is only a candidate for the checks below.
      const hash = answered ?? (a.relay.length === replies + 1 ? a.relay[replies]!.unconfirmed : undefined);
      if (hash === "none") return "The relay refused the enable";
      if (!hash) throw reconcile;
      try {
        const receipt = await chain.waitForTransactionReceipt({ hash, timeout: LATE_MS });
        if (receipt.transactionHash !== hash || receipt.to?.toLowerCase() !== address.toLowerCase()) throw reconcile;
        if (receipt.status === "reverted") return "The enable reverted";
        const tx = await chain.getTransaction({ hash });
        if (receipt.status !== "success" || tx.hash !== hash || tx.chainId !== AMOY.chain.id || tx.value !== 0n ||
            !receipt.blockHash || tx.blockHash !== receipt.blockHash || tx.blockNumber !== receipt.blockNumber ||
            tx.to?.toLowerCase() !== address.toLowerCase() || tx.input.toLowerCase() !== signed.toLowerCase()) throw reconcile;
        const blockNumber = await chain.getBlockNumber({ cacheTime: 0 });
        if (blockNumber < receipt.blockNumber) throw reconcile;
        const enabled = await chain.readContract({ address, abi: MINTERS, functionName: "globalMinters", args: [AMOY.marketplace], blockNumber });
        if (enabled !== true) throw reconcile;
      } catch { throw reconcile; }
      restoring = true;
      await opensSalesTo(c, a, address, AMOY.marketplace, false);
      if (await sellsIn(c, address) !== false) throw new Error("the chain still lets it");
      return "The creator's wallet turned it off";
    },
  };
  return { check, restore };
}

const link = (page: Person["page"], name: string) => page.getByRole("link", { name, exact: true });
/** What a dialog of My store says when it fails, or its end. */
async function finishes(x: Person, s: StepTools, done: string): Promise<string> {
  const [end, failed] = [x.page.getByTestId(done), x.page.getByRole("dialog").getByRole("alert")];
  await appears(x.page, s, end.or(failed).first(), INDEXED_MS);
  if (!(await end.isVisible())) throw new Error(`the Shop says “${(await failed.first().innerText()).replace(/\s+/g, " ").trim()}”`);
  return `The Shop says “${await text(x.page, done)}”`;
}
/** Opens My store on its collections, with the item's row in sight. */
export async function storeRow(c: Context, s: StepTools, collection: string, name: string) {
  const { page } = c.a;
  await page.goto(`${c.sites}/shop/my-store?tab=collections`);
  const its = page.getByTestId("store-collection").filter({ has: link(page, collection) });
  await appears(page, s, its);
  const toggle = its.getByTestId("store-collection-toggle");
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  const row = page.getByTestId("store-item").filter({ has: link(page, name) });
  await row.waitFor({ timeout: PAGE_MS });
  await row.scrollIntoViewIfNeeded();
  await s.shot("the item, in My store");
  return row;
}
type Listed = { name: string; credits: number; collection?: string };
type StoreChange = Listed | { name: string; left: () => number } | { discount: "active" | "cancelled" };

async function storeView(page: Person["page"], change: StoreChange | { name: string; removed: true }) {
  if ("discount" in change) {
    const rows = page.getByTestId("creator-sale").filter({ visible: true });
    const running = rows.and(page.locator('[data-status="active"], [data-status="scheduled"]'));
    const active = change.discount === "active";
    const row = rows.and(page.locator(`[data-status="${change.discount}"]`)).filter({ has: page.getByText(HATS, { exact: true }) }).first();
    const count = await running.count();
    const status = count + " running";
    if (!await row.isVisible()) return { ok: false, shown: status + ", no " + change.discount + " discount" };
    const tag = (await row.locator(".shop-saletag").allInnerTexts()).join(" ");
    const end = await row.getByTestId("creator-sale-end").isVisible();
    const shown = [status, change.discount, tag, end ? "End" : "no End"].join(", ");
    const ok = count === Number(active) && end === active && figure(tag) === PCT && tag.includes("%");
    return { ok, shown };
  }
  const collection = "credits" in change ? change.collection ?? HATS : HATS;
  const toggle = page.getByTestId("store-collection").filter({ has: link(page, collection) }).getByTestId("store-collection-toggle");
  if (!await toggle.isVisible()) return { ok: false, shown: "no collection" };
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
  const row = page.getByTestId("store-item").filter({ has: link(page, change.name) });
  if (!await row.isVisible()) return { ok: false, shown: "no item" };
  if ("left" in change) {
    const shown = (await row.getByTestId("store-item-stock").allInnerTexts()).join(" ").trim();
    return { ok: figure(shown) === change.left(), shown: shown || "no stock shown" };
  }
  const price = (await row.locator("[data-state]:visible").allInnerTexts()).join(" ").trim();
  const list = await row.getByTestId("store-item-list").isVisible();
  if ("removed" in change) {
    const unlisted = await row.locator('[data-state="unlisted"]:visible').isVisible();
    return { ok: unlisted && list && !/on sale/i.test(price), shown: (price || "no status") + (list ? ", Put on sale" : "") };
  }
  return { ok: !list && /on sale for/i.test(price) && /credits?/i.test(price) && figure(price) === change.credits, shown: (price || "no price") + (list ? ", Put on sale" : "") };
}

/** The result that the action before left open, over My store. A discount's step closes its own. */
export const leftOpen = (change: StoreChange) => "discount" in change ? null : "left" in change ? "shop-issue-done" : "shop-primary-listed";

export function storePage(c: Context, change: StoreChange, keep?: (page: Person["page"]) => Promise<void>): Step {
  const discount = "discount" in change;
  const what = discount ? `the ${PCT}% discount ${change.discount === "active" ? "running" : "ended"}`
    : "left" in change ? "the stock after issuing copies" : `the item for ${change.credits} Credits`;
  return {
    name: `A sees ${what} in My store without reloading, and after a reload`, part: "then",
    actor: "A", onFailure: "goes on",
    async run(s) {
      const { page } = c.a;
      const done = leftOpen(change);
      if (done) {
        const dialog = page.getByRole("dialog").filter({ has: page.getByTestId(done) });
        await dialog.getByRole("button", { name: done === "shop-primary-listed" ? "Done" : "Close", exact: true }).last().click();
        await dialog.waitFor({ state: "hidden", timeout: PAGE_MS });
      }
      // Measure the original tab first. Keep its document for the return from Manage.
      await keep?.(page);
      let tab: Person["page"] | undefined;
      try {
        const reload = keep ? { async reload(options: { waitUntil: "domcontentloaded"; timeout: number }) {
          tab = await c.a.context.newPage();
          observers.add(tab);
          await tab.route("**/*", route => readOnly(route, c.sites));
          c.a.page = tab;
          s.note("Reloading in a separate read-only tab");
          await tab.goto(page.url(), options);
          await tab.reload(options);
        } } : page;
        const failures = await watchAndReload(reload, () => storeView(c.a.page, change), s, discount ? what : change.name);
        if (failures.length) throw new Error(failures.join(". "));
      } finally {
        c.a.page = page;
        if (tab) {
          await closeObserver(tab);
          await page.bringToFront();
        }
      }
    },
  };
}

export const saleButton = (label: string, first: boolean) => label.trim().toLowerCase() === (first ? "enable & put on sale" : "put on sale");

/** Puts an item on sale from My store. `first`: whether the dialog has to ask for the collection's one-time approval too. */
export async function listsInStore(c: Context, s: StepTools, item: { name: string; credits: number; collection?: string; first?: boolean }): Promise<string> {
  const { page } = c.a;
  const row = await storeRow(c, s, item.collection ?? HATS, item.name);
  await row.getByTestId("store-item-list").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Price").fill(String(item.credits));
  const goes = dialog.getByRole("button", { name: /^(Put on sale|Enable & put on sale)$/i, disabled: false });
  await appears(page, s, goes);
  const said = (await goes.innerText()).trim();
  if (!saleButton(said, !!item.first)) throw new Error(`the button says “${said}”, for a collection that ${item.first ? "nobody sells yet" : "the Shop sells already"}`);
  await s.shot("the price, before it is put on sale");
  await goes.click();
  return finishes(c.a, s, "shop-primary-listed");
}

/** Issues `count` copies of the item to `to`, from My store. */
export async function issuesCopies(c: Context, s: StepTools, name: string, to: Hex, count: number): Promise<string> {
  const { page } = c.a;
  await (await storeRow(c, s, HATS, name)).getByTestId("store-item-issue").click();
  const first = page.getByRole("dialog").getByRole("group", { name: "Recipient 1" });
  await first.getByLabel("Address").fill(to);
  await first.getByLabel("Amount").fill(String(count));
  const issue = page.getByRole("dialog").getByRole("button", { name: "Issue", exact: true, disabled: false });
  await issue.waitFor({ timeout: PAGE_MS });
  await s.shot("who gets the copies, and how many");
  await issue.click();
  if (!c.gas) {
    const message = page.getByRole("dialog").getByRole("alert");
    await message.waitFor({ timeout: PAGE_MS });
    const text = (await message.innerText()).trim();
    if (text !== "This can't be done right now, and nothing was sent. Try again later.") throw new Error("The Shop says “" + text + "”");
    return text;
  }
  return finishes(c.a, s, "shop-issue-done");
}

/** Starts a discount of a day on the only collection with something on sale. */
export async function startsDiscountInStore(c: Context, s: StepTools): Promise<string> {
  const { page } = c.a;
  await page.goto(`${c.sites}/shop/my-store?tab=discounts`);
  const create = page.getByTestId("store-tab-new-discount");
  await appears(page, s, create);
  await s.shot("the creator's discounts");
  await create.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Discount percentage").fill(String(PCT));
  await dialog.getByLabel("Runs for").selectOption("1");
  await s.shot("the discount, before its review");
  await dialog.getByRole("button", { name: "Review", exact: true, disabled: false }).click();
  await dialog.getByText(new RegExp(`${PCT}% off, starts now`)).waitFor({ timeout: PAGE_MS });
  await s.shot("the review, before Start");
  await dialog.getByRole("button", { name: "Start", exact: true, disabled: false }).click();
  const said = await finishes(c.a, s, "shop-sale-started");
  await s.shot("the discount has started");
  // Left open, it covers the bell.
  await closeResult(page, "shop-sale-started");
  return said;
}
/** Ends the discount that runs, from its row in My store. */
export async function endsDiscountInStore(c: Context, s: StepTools): Promise<string> {
  const { page } = c.a;
  await page.goto(`${c.sites}/shop/my-store?tab=discounts`);
  const row = page.getByTestId("creator-sale").and(page.locator('[data-status="active"]'));
  await appears(page, s, row.first());
  if ((await row.count()) > 1) throw new Error("more than one discount is running");
  await s.shot("the discount that is running");
  await row.getByTestId("creator-sale-end").click();
  oneStoreCancellation(c.a);
  await row.getByTestId("creator-sale-end-confirm").click();
  const [ended, failed] = [page.getByTestId("creator-sale").and(page.locator('[data-status="cancelled"]')), page.getByTestId("creator-sale-end-error")];
  await appears(page, s, ended.or(failed).first(), INDEXED_MS);
  if (await failed.isVisible()) throw new Error(`the Shop says “${await text(page, "creator-sale-end-error")}”`);
  return "Its row says “Ended early”";
}

/** Opens the page of a collection that the creator has in Create. */
export async function opensInCreate(c: Context, s: StepTools, collection: string, name: string) {
  const { page } = c.a;
  await page.goto(`${c.sites}/create/collections`);
  const card = page.getByTestId("collection-card").filter({ has: page.getByTestId("collection-card-name").getByText(collection, { exact: true }) });
  await appears(page, s, card);
  await card.click();
  const row = rowOf(page, name);
  await row.getByTestId("item-sale-status").waitFor({ timeout: PAGE_MS });
  await row.scrollIntoViewIfNeeded();
  await s.shot("the item, in Create");
  return row;
}
/** The end of one of Create's dialogs about a sale. */
async function finishesInCreate(c: Context, s: StepTools): Promise<void> {
  const [done, failed] = [c.a.page.getByTestId("success-modal-done"), c.a.page.getByTestId("sale-error-modal")];
  await appears(c.a.page, s, done.or(failed).first(), INDEXED_MS);
  if (await failed.isVisible()) throw new Error(`Create says “${await text(c.a.page, "sale-error-modal")}”`);
  await s.shot("Create says that it is done");
  await done.click();
}
async function openRemoval(c: Context, s: StepTools, name: string, reprice: boolean) {
  const gate = c.gas ? await guardRemoval(c, undefined, reprice) : undefined;
  const row = await opensInCreate(c, s, HATS, name);
  gate?.bind(c.a.page);
  return { row, gate };
}

export async function changesPrice(c: Context, s: StepTools, name: string, credits: number): Promise<void> {
  const { row, gate } = await openRemoval(c, s, name, true);
  await row.getByTestId("item-row-edit-price").click();
  await c.a.page.getByTestId("update-price-input").fill(String(credits));
  await s.shot("the new price");
  await c.a.page.locator('[data-testid="update-price-submit"]:enabled').click({ timeout: PAGE_MS });
  await finishesInCreate(c, s);
  gate?.finish();
}
export async function takesOffSale(c: Context, s: StepTools, name: string): Promise<void> {
  const { row, gate } = await openRemoval(c, s, name, false);
  await removeRow(c, s, row);
  gate?.finish();
}
async function removeRow(c: Context, s: StepTools, row: ReturnType<typeof rowOf>) {
  await row.getByTestId("item-actions").click();
  await c.a.page.getByTestId("item-remove-from-sale").click();
  const confirm = c.a.page.locator('[data-testid="remove-listing-confirm"]:enabled');
  await confirm.waitFor({ timeout: PAGE_MS });
  await s.shot("what Create asks, before it takes the item down");
  await confirm.click();
  await finishesInCreate(c, s);
}

/** What an item's page asks for it: its price in Credits, and the one struck next to it, or null when it isn't for sale. */
export async function asksOnPage(x: Person, sites: string, item: Item): Promise<{ credits: number; was: number | null } | null> {
  const { page } = x;
  await page.goto(itemUrl(sites, item));
  const none = page.getByTestId("detail-not-for-sale");
  await none.or(page.getByTestId("payment-panel")).first().waitFor({ timeout: PAGE_MS });
  if (await none.isVisible()) return null;
  // A price in MANA names its network.
  if (await page.getByTestId("price-network").count()) throw new Error(`the page asks for MANA: “${await text(page, "item-price")}”`);
  const was = page.getByTestId("detail-price-was");
  return { credits: figure(await text(page, "item-price")), was: (await was.count()) ? figure(await text(page, "detail-price-was")) : null };
}
/** B sees the item at that price once the Shop knows of it, with a way to buy it. */
export const seesPrice = (c: Context, item: () => Made, credits: number, { was = null, name }: { was?: number | null; name?: string } = {}): Step => ({
  name: name ?? `B can buy it for ${credits === 1 ? "a Credit" : `${credits} Credits`}`, part: "then",
  actor: "B",
  async run(s) {
    const { page } = c.b;
    await s.wait(`the item's page to ask for ${credits} Credits${was ? `, and strike ${was}` : ""}`, async () => {
      const asks = await asksOnPage(c.b, c.sites, item());
      return asks?.credits === credits && asks.was === was ? true : undefined;
    }, INDEXED_MS);
    // An account that is short of Credits is offered to get them, in the place of Buy.
    await buyButton(page).or(page.getByTestId("cta-top-up")).first().waitFor({ timeout: PAGE_MS });
    return `“${item().name}”, for ${credits} Credits${was ? `, with ${was} struck` : ""}. It buys nothing`;
  },
});
export const findsInShop = (c: Context, item: () => Made): Step => ({
  name: `B finds it in the Shop's list`, part: "then",
  actor: "B",
  async run(s) {
    const [{ page }, { contract, itemId, name }] = [c.b, item()];
    const card = page.locator(`a[href*="/shop/item/${contract}/${itemId}" i]`).first();
    await s.wait("the list to have it", async () => {
      await page.goto(`${c.sites}/shop/items?q=${encodeURIComponent(name)}`);
      return (await card.waitFor({ timeout: 10_000 }).then(() => true, () => false)) || undefined;
    }, INDEXED_MS);
    await card.scrollIntoViewIfNeeded();
    await s.shot("the list");
    await card.click();
    await page.getByRole("heading", { level: 1, name }).waitFor({ timeout: PAGE_MS });
  },
});
export const cantBuyIt = (c: Context, item: () => Made): Step => ({
  name: "B can't buy it any more", part: "then",
  actor: "B",
  async run(s) {
    await s.wait("the item's page to say that it isn't for sale", async () => ((await asksOnPage(c.b, c.sites, item())) === null ? true : undefined), INDEXED_MS);
    if (await buyButton(c.b.page).isVisible()) throw new Error("the page offers to buy it");
    return `The page says “${await text(c.b.page, "detail-not-for-sale")}”`;
  },
});
/** A check of one request about an item that is known only once the steps run. */
export const about = (item: () => Made, stops: (i: Made) => Stops): Stops => (asked) => stops(item())(asked);

// Create puts the signature length immediately after the unpadded call (functionDataCall).
function createCancellation(from: Hex, call: Hex, signature: Hex) {
  const word = (n: number) => toHex(n, { size: 32 });
  if (size(signature) !== 65 || !/1[bc]$/i.test(signature)) throw new Error("Unexpected removal signature");
  return concatHex(["0xd8ed1acc", padHex(from), word(96), word(128 + size(call)), word(size(call)),
    call, word(65), padHex(signature, { size: 96, dir: "right" })]);
}

export const mayPayRemoval = (a: Person) => !a.cut.length && !a.wallet.submissions && a.relayed.length === 1 &&
  a.relay.length === 1 && a.relay[0]!.notSent === true;

export function requireRemoval(a: Person) {
  const reply = a.relay[0];
  const accepted = reply?.hash ? !a.wallet.submissions : reply?.notSent && a.wallet.sent.length === 1;
  if (a.cut.length || a.relayed.length !== 1 || a.relay.length !== 1 || !accepted)
    throw new Error("No confirmed removal request from Create");
}

/** Install before opening Create. Bind the collection page only once its item is visible. */
export async function guardRemoval(c: Context, url?: string, reprice = false) {
  const { a } = c;
  const { wallet } = a;
  if (!c.gas || wallet.holds || wallet.signedMeta || wallet.signed.length !== 1 || wallet.submissions ||
      !a.relayReply || a.relayed.length || a.cut.length)
    throw new Error("Expected one isolated removal");
  let tab: Person["page"] | undefined, submitted = false;
  let signed: NonNullable<Parameters<typeof checkPost>[2]> | undefined;
  oneStoreCancellation(a, reprice ? { chain: c.chain, envelope: () => submitted ? signed?.data : undefined } : undefined);
  const stop = () => {
    a.cut.push("Unexpected removal request");
    throw new Error("Unexpected removal request");
  };
  wallet.signedMeta = (to, call, signature, nonce, split) => {
    if (!tab || signed || submitted || split || a.cut.length || to.toLowerCase() !== AMOY.marketplace.toLowerCase()) return stop();
    signed = { to, call, nonce, data: createCancellation(a.address, call, signature) };
  };
  await a.context.route("**/transactions-api/**", guarded(async route => {
    const req = route.request();
    if (req.method() !== "POST") return route.fallback();
    if (!tab || submitted || !signed || a.cut.length || req.url() !== c.sites + "/transactions-api/v1/transactions" ||
        req.redirectedFrom() || req.frame() !== tab.mainFrame() || tab.url() !== url) return stop();
    let postData: string;
    try {
      const body = req.postDataJSON();
      checkPost(body, a.address, signed);
      postData = JSON.stringify(body);
    } catch { return stop(); }
    submitted = true;
    // The original page registers its request before routing. The Manage tab has no such listener.
    const record = a.relayReply!(req);
    if (a.relayed.length !== 1 || a.relay.length) {
      record(0, null);
      return stop();
    }
    try {
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS, postData });
      record(response.status(), await response.json().catch(() => null));
      await route.fulfill({ response });
    } catch {
      record(0, null);
      a.cut.push("The removal reply could not be delivered");
      await route.abort();
    }
  }));
  return {
    bind(page: Person["page"]) {
      const target = new URL(page.url());
      if (tab || target.origin !== c.sites || !/^\/create\/collections\/[\w-]+$/.test(target.pathname) ||
          target.search || target.hash || (url ? url !== target.href : page !== a.page)) return stop();
      url = target.href;
      tab = page;
    },
    finish() {
      if (!submitted) return stop();
      requireRemoval(a);
    },
  };
}

// My store gets isOnSale from items and the primary price from shop. Watch only the original tab.
export function storeReads(page: Person["page"], origin: string, contract: string, name: string, now = Date.now) {
  type List = { last?: number; first?: number };
  const elapsed = (ms: number) => (Math.floor(ms / 100) / 10).toFixed(1) + "s";
  const items: List = {}, prices: List = {};
  let back: number | undefined;
  /** What the server answered to each read that the page made after the return. */
  const since = new Set<Request>(), answers: Promise<string>[] = [];
  async function answered(request: Request, at: number) {
    const response = request.existingResponse();
    const what = (list(request) === items ? "items" : "shop") + " HTTP " + (response?.status() ?? "?") + " at " + elapsed(at - back!);
    const rows = (await response?.json().catch(() => undefined) as { data?: { name: string; isOnSale?: boolean }[] } | undefined)?.data;
    if (!rows) return what + ", unread";
    const row = rows.find(r => r.name === name);
    return what + (row && row.isOnSale !== false ? ", on sale" : list(request) === items && !row ? ", no item" : ", off sale");
  }
  function list(request: Request) {
    if (request.method() !== "GET") return;
    const url = new URL(request.url());
    if (url.origin !== origin || url.searchParams.get("contractAddress")?.toLowerCase() !== contract.toLowerCase()) return;
    if (url.pathname === "/shop-api/v3/catalog/items") return items;
    if (url.pathname === "/shop-api/v3/catalog/shop" && url.searchParams.get("listingType") === "primary") return prices;
  }
  function finished(request: Request) {
    if (back !== undefined) {
      if (since.has(request)) answers.push(answered(request, now()));
      return;
    }
    const read = list(request);
    if (read && request.existingResponse()?.ok()) read.last = now();
  }
  function started(request: Request) {
    if (back === undefined) return;
    const read = list(request);
    if (!read) return;
    since.add(request);
    read.first ??= now();
  }
  page.on("requestfinished", finished);
  page.on("request", started);
  function stop() {
    page.off("requestfinished", finished);
    page.off("request", started);
  }
  function detail(name: string, { last, first }: List, at: number) {
    const age = last === undefined ? "no earlier " + name + " read recorded" :
      elapsed(at - last) + " since the last " + name + " read" + (at - last < 30_000 ? " (under 30s)" : "");
    return age + (first === undefined ? ", no new " + name + " read" : ", new " + name + " read after " + elapsed(first - at));
  }
  return {
    returned() { back = now(); },
    stop,
    /** `reload`: looks again after one reload when the page never changes. The step still fails. */
    async check(s: Pick<StepTools, "note">, watch: () => Promise<void>, reload?: () => Promise<void>) {
      if (back === undefined) throw new Error("Manage did not return to My store");
      const at = back;
      const summary = () => "Return to My store — " + detail("items", items, at) + ". " + detail("shop", prices, at);
      try {
        await watch();
      } catch (error) {
        const why = (error instanceof Error ? error.message : "My store check failed") + ". " + summary();
        const reloaded = await reload?.().then(() => ". After one reload it is off sale",
          again => ". After one reload: " + (again instanceof Error ? again.message : "not off sale either"));
        throw new Error(why + (reloaded ?? ""));
      } finally {
        stop();
        s.note(summary());
        const said = await Promise.all(answers);
        if (said.length) s.note("What the server answered after the return: " + said.join(". "));
      }
    },
  };
}

async function removeInManage(c: Context, s: StepTools, item: Listed, returning: () => void) {
  const a = c.a;
  const store = a.page;
  if (!(await storeView(store, item)).ok) throw new Error("My store no longer shows the listing to remove");
  const manage = store.getByTestId("store-collection").filter({ has: link(store, HATS) }).getByTestId("store-manage");
  const url = new URL(await manage.getAttribute("href") ?? "", store.url());
  if (url.origin !== c.sites || !/^\/create\/collections\/[\w-]+$/.test(url.pathname) ||
      url.search || url.hash || await manage.getAttribute("target") !== "_blank") throw new Error("Expected Manage to open this collection in Create");
  const gate = await guardRemoval(c, url.href);
  const [tab] = await Promise.all([a.context.waitForEvent("page", { timeout: PAGE_MS }), manage.click()]);
  await visitTab(store, tab, s, async () => {
    await tab.waitForURL(url.href, { timeout: PAGE_MS });
    a.page = tab;
    try {
      const row = rowOf(tab, item.name);
      await row.getByTestId("item-sale-status").waitFor({ timeout: PAGE_MS });
      await row.scrollIntoViewIfNeeded();
      await s.shot("Manage opened this item’s collection");
      gate.bind(tab);
      await removeRow(c, s, row);
      gate.finish();
    } finally { a.page = store; }
  }, returning);
}

export function storeRemoval(c: Context, item: Listed) {
  let original: import("playwright-core").JSHandle<Document> | undefined;
  let reads: ReturnType<typeof storeReads> | undefined;
  const unchanged = async () => {
    if (!original || !await original.evaluate(doc => doc === document).catch(() => false))
      throw new Error("The original My store page was reloaded or closed");
  };
  const listed = storePage(c, item, async page => { original = await page.evaluateHandle(() => document); });
  const removed: Step = {
    name: "A sees the item off sale in My store without reloading", actor: "A", part: "then", onFailure: "goes on",
    async run(s) {
      if (!reads) throw new Error("The original store list was not tracked");
      const view = () => storeView(c.a.page, { name: item.name, removed: true });
      await reads.check(s, () => observe(async () => {
        await unchanged();
        return view();
      }, s, item.name + " off sale", true), async () => {
        await c.a.page.reload({ waitUntil: "domcontentloaded", timeout: PAGE_MS });
        await observe(view, s, item.name + " off sale after a reload", false);
      });
    },
  };
  return {
    listed, removed,
    track(contract: string) { if (c.gas) reads = storeReads(c.a.page, c.sites, contract, item.name); },
    async remove(s: StepTools) {
      if (!reads) throw new Error("The original store list was not tracked");
      try {
        await unchanged();
        await removeInManage(c, s, item, reads.returned);
      } catch (error) {
        reads.stop();
        throw error;
      }
    },
  };
}
