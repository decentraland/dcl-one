// The catalogue's cart and Credits areas.
import { readJson } from "./response.mts";
import type { Locator } from "playwright-core";
import { formatEther, parseEther, type Hex } from "viem";
import { enterAccount, leaveAccount, passLogin, sentFromNow, signIn } from "./actor.mts";
import { asItem, byEmail, DOLLARS, INBOX, later, manaPermission, mustSay, needsGas, owned, pick, seesFunds, seesPermission, STAGED_FUNDS, STAGED_PERMISSION, variants, waits, type Variant } from "./case.mts";
import { mintsIn, succeeded, type Minted } from "./chain.mts";
import { CHAIN_MS, CREATOR_NOTICE, creditsDown, eachOf, hasCredits, lower, PAGE_MS, inMyItems, purchase, topBar, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { appears, catalogue, figure, fillCart, followPurchase, itemsAt, itemUrl, payCart, priceIn, resales, shopApi, text, type Item, type ItemRow, type Token } from "./shop.mts";
import { Waiting, type Stops, type StepTools } from "./evidence.mts";
import { guarded } from "./browser.mts";
import { cardsPaused, cartByCard, PACK_BY_CARD, PACK_LATER } from "./cases-card.mts";
import { asksForCredits, holdsCredits, STAGED_CREDIT, STAGED_CREDITS } from "./cases-credits.mts";
import { creditsOf, creditsOff, grantsOf, mockCardProblem } from "./credits.mts";
import { fundsOf } from "./funding.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { signedGet, signedPost } from "./signed.mts";
import { OFFERS, restage, seesNoCredits, stage, stagePrice } from "./stage.mts";
import { accepts, buysNew, buysWithCredits, either, inAnyOrder, letsSpendMana, MARKETPLACE, once, payment, STORE } from "./stops.mts";

const TWO = "Two items and not three: a run that sends nothing can't top the wallets up, and theirs covers no more.";
const lines = (x: Person) => x.page.locator("article.shop-cartline");
/** The cart's line of an item. */
const lineOf = (x: Person, i: Item) => lines(x).filter({ has: x.page.locator(`a[href*="/item/${i.contract}/${i.itemId}"]`) });
const payAll = (x: Person) => x.page.locator('[data-testid="pay-with-mana"]:not([disabled])');
/** Every button that would pay for the cart, whatever with. */
const payAny = (x: Person) => x.page.locator('button[data-testid^="pay-with-"]:not([disabled])');

type SavedLine = { id: string; asset: { token: { itemId: string } }; method: "mana" | "credits" | null; quantity: number };
const cartKey = (who: Person | null) => "dcl-shop-cart:v1:" + (who ? lower(who.address) : "anonymous");
const savedCart = (tab: Person, who: Person | null): Promise<SavedLine[]> =>
  tab.page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").lines ?? [], cartKey(who));
const saveCart = (tab: Person, who: Person | null, rows: SavedLine[]) =>
  tab.page.evaluate(({ key, rows }) => localStorage.setItem(key, JSON.stringify({ version: 1, lines: rows })), { key: cartKey(who), rows });

/** Guest quotes can offer only Credits. Read the MANA price in the catalogue and check payment on the signed-in page. */
export async function cartItems(sites: string, preferred: string, stock: number[], price?: bigint): Promise<Item[]> {
  type Quote = { asset?: { contract: string; token: { itemId: string } }; eligibility?: { allowed: string[] }; settlement?: { method: string; key: unknown }[] };
  for (const filter of ["contractAddress=" + preferred, "network=MATIC&includeSocialEmotes=false"]) {
    const rows = await catalogue(sites, filter + "&isOnSale=true&first=100&sortBy=cheapest");
    const groups = new Map<string, Item[]>();
    const seen = new Set<string>();
    const candidates = rows.filter(r => {
      const id = lower(r.contractAddress) + "/" + r.itemId;
      if (seen.has(id) || r.tradeId || r.available < Math.min(...stock) || r.priceCurrency !== "MANA" || BigInt(r.price) <= 0n ||
          (price !== undefined && String(price) !== r.price)) return false;
      seen.add(id);
      return true;
    }).sort((a, b) => b.available - a.available);
    while (candidates.length) {
      const batch = candidates.splice(0, 10);
      const lines = batch.map(r => ({
        asset: { chainId: AMOY.chain.id, contract: lower(r.contractAddress), token: { kind: "item", itemId: r.itemId } },
        listing: { acquisition: "store" }, quantity: 1,
      }));
      const reply = await fetch(sites + "/shop-api/v1/purchase-offers", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ lines }),
        redirect: "error", signal: AbortSignal.timeout(PAGE_MS),
      });
      const { offers } = await readJson(reply, "The Store quote request failed") as { offers: Quote[] };
      for (const [i, row] of batch.entries()) {
        const offer = offers[i];
        const contract = lower(row.contractAddress);
        if (!offer?.asset || lower(offer.asset.contract) !== contract || offer.asset.token.itemId !== row.itemId ||
            !offer.eligibility?.allowed?.includes("credits")) continue;
        const key = offer.settlement?.find(x => x.method === "credits")?.key;
        if (!key) continue;
        const group = contract + JSON.stringify(key);
        const items = groups.get(group) ?? [];
        if (row.available < stock[items.length]!) continue;
        items.push({ contract, itemId: row.itemId });
        if (items.length === stock.length) return items;
        groups.set(group, items);
      }
    }
  }
  throw new Waiting(`The cart needs ${stock.length} Store items in one collection for MANA and Credits with stock of ${stock.join(", ")}${price ? " at " + formatEther(price) + " MANA" : ""}`);
}

/** Items of the harness's collection at its price, in the cart. */
const filled = (c: Context, x: Person, got: (items: Item[]) => void, count = 2, stock?: number[], priced = false): Step => ({
  name: `${x.name} puts ${count} items in the cart`, part: "given",
  actor: x.name,
  async run(s) {
    const items = stock ? await cartItems(c.sites, c.item.contract, stock, priced ? parseEther(c.price) : undefined)
      : await itemsAt(c.sites, c.item.contract, parseEther(c.price), count);
    got(items);
    await fillCart(x.page, c.sites, items, s);
    return `Items ${items.map((i) => i.itemId).join(", ")} of the collection`;
  },
});

/** Pays the open cart for `items`, all from the Collection Store. */
const paysAll = (c: Context, x: Person, items: () => Item[], first: boolean, prices?: string[]): Step[] => {
  let minted: Minted[] = [];
  const bar = topBar(c, x);
  const order = () => items().map((item, index) => ({ item, price: prices?.[index] ?? c.price }));
  const total = () => formatEther(order().reduce((sum, line) => sum + parseEther(line.price), 0n));
  const permission: Stops = (asked) => letsSpendMana(STORE, total())(asked);
  const pays = (gas: boolean): Stops => (asked) => buysNew(x.address, order(), gas)(asked);
  return [
    {
      name: `${x.name} pays for all of them at once${first ? ", and is asked for a permission first" : ", with no permission asked"}`, part: "when",
      actor: x.name,
      stops: (asked) => (first ? permission : pays(false))(asked),
      asks: first ? [permission, ...payment(pays)] : [pays(false)],
      async run(s) {
        const bought = await purchase(c, s, items().length, () => bar.during(async () => void (await payCart(x.page, "mana", s))), x);
        minted = bought.minted;
        eachOf(minted, items());
        if (new Set(bought.minted.map((t) => t.hash)).size !== 1) throw new Error("the cart was paid in more than one transaction");
        if (bought.spent !== parseEther(total())) throw new Error(`${x.name} paid ${formatEther(bought.spent)} MANA, not ${total()}`);
        if (s.permissions() !== (first ? 1 : 0)) throw new Error(`the Shop asked for ${s.permissions()} permissions`);
        return `Paid ${total()} MANA in one transaction`;
      },
    },
    bar.step,
    { name: `${x.name} sees them in My items`, part: "then", actor: x.name, run: (s) => inMyItems(c, s, x, minted) },
  ];
};

/** A pays for two items at once with Credits, which `has` says it has. */
const paysWithCredits = (c: Context, has: (got: (credits: number) => void) => Step): Step[] => {
  let [had, total] = [NaN, NaN];
  let items!: Item[];
  let minted: Minted[] = [];
  const pays: Stops = (asked) => buysWithCredits(c.a.address, items.map((item) => ({ item, price: c.price })), () => total)(asked);
  return [
    has((credits) => (had = credits)),
    filled(c, c.a, (i) => (items = i)),
    {
      name: "A pays for all of them at once with Credits", part: "when",
      actor: "A",
      stops: pays,
      async run(s) {
        await asksForCredits(c, c.a);
        const bought = await purchase(c, s, items.length, async () => void (await payCart(c.a.page, "credits", s, (amount) => (total = priceIn(amount)))));
        minted = bought.minted;
        eachOf(minted, items);
        if (new Set(bought.minted.map((t) => t.hash)).size !== 1) throw new Error("the cart was paid in more than one transaction");
        if (bought.spent) throw new Error(`A paid ${formatEther(bought.spent)} MANA too`);
        return `Paid ${total} Credits in one transaction`;
      },
    },
    creditsDown(c, c.a, () => had, () => total),
    { name: "A sees them in My items", part: "then", actor: "A", run: (s) => inMyItems(c, s, c.a, minted) },
  ];
};

/** Pays the open cart up to its first request, whatever it is. */
const pays = async (x: Person, s: Parameters<Step["run"]>[0]) => {
  await appears(x.page, s, payAll(x));
  await s.shot("the cart, before paying");
  await payAll(x).click();
  await followPurchase(x.page, s, "success-done");
};

/** Waits until what `x` has `sent` gave it one of each of `items`, and throws at more than one. */
async function gotEach(c: Context, x: Person, s: StepTools, sent: () => Hex[], items: Item[]): Promise<string> {
  const got = await s.wait("the receipts of one of each item", async () => {
    const receipts = await succeeded(c.chain, sent());
    const minted = items.map((i) => mintsIn(receipts, i.contract, x.address).filter((t) => t.itemId === i.itemId).length);
    return minted.every(Boolean) ? minted : undefined;
  }, CHAIN_MS);
  if (got.some((n) => n !== 1)) throw new Error(`${x.name} got ${got.join(" and ")} of the items, in their order, not one of each`);
  return `${x.name} has one of each`;
}

const fillsAndPays = "fills the cart and pays";
const STAGED_IF_FREE = "Without gas, staged: enough MANA to pay. Only this run's window sees it.";
/** The MANA that the cart takes, whatever `x` holds: a run that sends nothing may find less. */
const canPay = (c: Context, x: Person): Step[] => (c.gas ? [] : [seesFunds(c, x, String(5 * Math.max(1, Number(c.price))))]);
const CART = variants("UC-07", "Pay for several items at once", [
  {
    v: "a", title: "with MANA, first time", roles: { b: fillsAndPays }, missing: CREATOR_NOTICE, note: TWO, sends: "alone", staged: STAGED_IF_FREE,
    steps(c) {
      let items!: Item[];
      return [...canPay(c, c.b), manaPermission(c, c.b, STORE, "the Collection Store", false), filled(c, c.b, (i) => (items = i)), ...paysAll(c, c.b, () => items, true)];
    },
  },
  {
    v: "b", title: "with MANA, already authorized", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, note: TWO, sends: "alone", staged: STAGED_IF_FREE,
    steps(c) {
      let items!: Item[];
      return [...canPay(c, c.a), manaPermission(c, c.a, STORE, "the Collection Store", true), filled(c, c.a, (i) => (items = i)), ...paysAll(c, c.a, () => items, false)];
    },
  },
  {
    v: "c", title: "two copies of one item", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone", staged: STAGED_IF_FREE,
    steps: (c) => [
      ...canPay(c, c.a),
      manaPermission(c, c.a, STORE, "the Collection Store", true),
      {
        name: "A puts an item in the cart, and asks for one more", part: "given",
        actor: "A",
        async run(s) {
          await fillCart(c.a.page, c.sites, [c.item], s);
          await s.shot("the cart, with one copy");
          await lines(c.a).getByRole("button", { name: /^More / }).click();
          await c.a.page.getByRole("heading", { name: /Cart: 2 Items/ }).waitFor({ timeout: PAGE_MS });
        },
      },
      ...paysAll(c, c.a, () => [c.item, c.item], false),
    ],
  },
  {
    v: "d", title: "items sold in two ways, so two payments", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone", staged: STAGED_IF_FREE,
    note: "One item is sold by the Collection Store and the other by a listing that its creator signed.",
    steps(c) {
      let listed!: ItemRow;
      let sent: () => Hex[];
      let had = 0n;
      const listedFor = (gas: boolean): Stops => (asked) => accepts("listing", [{ asset: asItem(listed), price: c.price }], gas)(asked);
      const [fromStore, permission, listing]: Stops[] = [buysNew(c.a.address, [{ item: c.item, price: c.price }]), letsSpendMana(MARKETPLACE, c.price), listedFor(false)];
      const byItself = once(listedFor(true));
      return [
        ...canPay(c, c.a),
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        ...(c.gas ? [manaPermission(c, c.a, MARKETPLACE, "the marketplace", false)] : []),
        {
          name: "A puts one of each in the cart", part: "given",
          actor: "A",
          async run(s) {
            listed = await pick(c.sites, `item for ${c.price} MANA that a creator's listing sells`, "isOnSale=true&first=200", (r) => r.priceCurrency === "MANA" && !!r.tradeId && r.available > 0 && r.price === String(parseEther(c.price)));
            await fillCart(c.a.page, c.sites, [c.item, asItem(listed)], s);
            return `“${listed.name}” is the listed one`;
          },
        },
        {
          name: "A pays for both, one payment after the other", part: "when",
          actor: "A",
          stops: either(fromStore!, permission!, listing!),
          // The relay can refuse a payment right after its permission.
          asks: inAnyOrder(fromStore!, permission!, listing!).flatMap((one) => [one, { maybe: byItself }]),
          async run(s) {
            sent = sentFromNow(c.a);
            had = (await fundsOf(c.chain, c.a.address)).mana;
            await pays(c.a, s);
          },
        },
        {
          name: "A owns one of each and paid for them once, and the cart is empty", part: "then",
          actor: "A",
          async run(s) {
            await gotEach(c, c.a, s, () => sent(), [c.item, asItem(listed)]);
            await c.a.page.goto(`${c.sites}/shop/cart`);
            await c.a.page.getByTestId("cart-empty").waitFor({ timeout: PAGE_MS });
            // The relay can send a payment and lose its answer: only the balance tells of that one.
            const total = 2n * parseEther(c.price);
            const spent = await s.wait("A's balance after both payments", async () => {
              const now = had - (await fundsOf(c.chain, c.a.address)).mana;
              return now >= total ? now : undefined;
            }, CHAIN_MS);
            if (spent !== total) throw new Error(`A paid ${formatEther(spent)} MANA, not ${formatEther(total)}`);
            return `Paid ${formatEther(spent)} MANA in all`;
          },
        },
      ];
    },
  },
  {
    v: "e", title: "with Credits", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, note: TWO, sends: "alone", staged: STAGED_CREDIT, pending: creditsOff,
    steps: (c) => paysWithCredits(c, (got) => hasCredits(c, c.a, got)),
  },
  cartByCard("f", "short of Credits", (c, got) => filled(c, c.a, got)),
  {
    v: "g", title: "signed out, so it asks to sign in and goes on", roles: { a: fillsAndPays }, signedOut: ["a"], missing: CREATOR_NOTICE, note: TWO, sends: "alone", staged: STAGED_IF_FREE + " It sees no Credits either.",
    steps(c) {
      let items!: Item[];
      return [
        ...canPay(c, c.a),
        // The checkout goes on to hold Credits as soon as A is back, unless it knows by then that A has none.
        ...(c.gas ? [] : [{
          name: "A has no Credits", part: "given", actor: "Staged",
          run: async () => seesNoCredits(c.a, await signedGet<object>(c.a.key, `${c.sites}/shop-api/v1/users/${lower(c.a.address)}/credits`)),
        } satisfies Step]),
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        filled(c, c.a, (i) => (items = i)),
        {
          name: "A presses Checkout, and signs in", part: "when",
          actor: "A",
          async run(s) {
            await s.shot("the cart, signed out");
            await c.a.page.getByRole("button", { name: "Checkout" }).click();
            await passLogin(c.a, s);
          },
        },
        {
          name: "A is back in the cart, with the same items", part: "then",
          actor: "A",
          async run(s) {
            await c.a.page.waitForURL(/\/shop\/cart/, { timeout: PAGE_MS });
            for (const i of items) await lineOf(c.a, i).waitFor({ timeout: PAGE_MS });
            await c.a.page.waitForTimeout(3000);
            if ((await lines(c.a).count()) !== items.length) throw new Error(`the cart has ${await lines(c.a).count()} items`);
            await s.shot("the cart, right after signing in");
            const open = c.a.page.getByRole("dialog");
            if (!(await open.count())) return "The cart waits for A to choose how to pay";
            const words = (await open.first().innerText()).replace(/\s+/g, " ");
            await open.first().getByRole("button", { name: /^(Close|Cancel)$/ }).first().click();
            return `The checkout goes on by itself and says “${words.slice(0, 160)}”`;
          },
        },
        ...paysAll(c, c.a, () => items, false),
      ];
    },
  },
  {
    v: "h", title: "an email account, with MANA", roles: { a: `${fillsAndPays} with an email account` }, email: true, missing: CREATOR_NOTICE, note: TWO, staged: `${STAGED_FUNDS} ${STAGED_PERMISSION}`,
    steps(c) {
      let items!: Item[];
      return [seesFunds(c, c.a, "5"), seesPermission(c, c.a, STORE, "the Collection Store"), filled(c, c.a, (i) => (items = i)), ...paysAll(c, c.a, () => items, false)];
    },
  },
  {
    v: "j", title: "an email account, with Credits", roles: { a: `${fillsAndPays} with an email account` }, email: true, missing: CREATOR_NOTICE, note: TWO, staged: `${STAGED_CREDITS} ${STAGED_CREDIT}`,
    steps: (c) => paysWithCredits(c, () => holdsCredits(c, c.a, 100)),
  },
  cartByCard("k", "an email account short of Credits", (c, got) => filled(c, c.a, got), true),
  {
    v: "i", title: "a whole look", roles: { a: "adds a look to the cart" }, missing: CREATOR_NOTICE, blocked: `${DOLLARS}, and every look there has an item with one`,
    steps(c) {
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        {
          name: "A opens a look, and adds what is on sale of it to the cart", part: "given",
          actor: "A",
          async run(s) {
            const looks = (await shopApi<{ outfits?: { id: string; name: string; items: { contractAddress: string; itemId: string }[] }[] }>(c.sites, "outfits"))?.outfits ?? [];
            for (const look of looks) {
              const rows = (await Promise.all(look.items.map(async (i) => (await catalogue(c.sites, `contractAddress=${i.contractAddress}&itemId=${i.itemId}`)).find((r) => r.itemId === i.itemId)))).filter((r) => r !== undefined);
              const onSale = rows.filter((r) => r.available > 0 && r.priceCurrency);
              if (!onSale.length) continue;
              await c.a.page.goto(`${c.sites}/shop/items/outfits/${look.id}`);
              const add = c.a.page.getByRole("button", { name: /^Add \d+ items? to cart$/i });
              await add.waitFor({ timeout: PAGE_MS });
              await s.shot("the look");
              const said = await add.innerText();
              if (Number(said.match(/\d+/)![0]) !== onSale.length) throw new Error(`the look says “${said}”, and ${onSale.length} of its items are on sale`);
              await add.click();
              await c.a.page.waitForTimeout(1500);
              await s.shot("the look, added");
              await c.a.page.goto(`${c.sites}/shop/cart`);
              await lines(c.a).nth(onSale.length - 1).waitFor({ timeout: PAGE_MS });
              return `“${look.name}”: ${onSale.length} of its ${look.items.length} items are on sale`;
            }
            throw new Error("the site has no look today with something on sale");
          },
        },
        later("A pays for all of it", "when", "A"),
        later("A owns every item of the look that was on sale", "then", "A"),
      ];
    },
  },
  {
    v: "l", title: "sign in with a full cart, and switch accounts",
    roles: { a: "signs in with a cart", b: "has another cart" }, signedOut: ["a", "b"],
    steps(c) {
      let items!: Item[];
      const check = async (x: Person, expected: Item[], units: number) => {
        await c.a.page.goto(`${c.sites}/shop/cart`);
        await c.a.page.getByRole("heading", { name: new RegExp(`Cart: ${units} Items?\\b`) }).waitFor({ timeout: PAGE_MS });
        for (const i of expected) await lineOf(c.a, i).waitFor({ timeout: PAGE_MS });
        const rows = await savedCart(c.a, x);
        if (await lines(c.a).count() !== expected.length || rows.length !== expected.length) throw new Error(`${x.name} sees ${await lines(c.a).count()} lines instead of ${expected.length}`);
        if (x === c.a) {
          const overlap = rows.find((row) => row.asset.token.itemId === items[0]!.itemId);
          const guest = rows.find((row) => row.asset.token.itemId === items[1]!.itemId);
          if (overlap?.quantity !== 2 || overlap.method !== "mana" || guest?.method !== null) throw new Error(`The saved line has ${overlap?.quantity} copies paid with ${overlap?.method}. The guest line kept ${guest?.method}`);
        }
        return `${x.name} sees ${units} copies in ${expected.length} lines`;
      };
      return [
        filled(c, c.a, (found) => (items = found), 3, [2, 1, 1]),
        {
          name: "One guest item is already in A's saved cart, and B has a cart too", part: "given", actor: "A",
          async run() {
            const rows = await savedCart(c.a, null);
            const [one, two, three] = items.map((i) => rows.find((r) => r.asset.token.itemId === i.itemId)!);
            if (!one || !two || !three) throw new Error("the guest cart did not keep all three items");
            await saveCart(c.a, c.a, [{ ...one, quantity: 2, method: "mana" }, three]);
            await saveCart(c.a, c.b, [three]);
            await saveCart(c.a, null, [one, { ...two, method: "mana" }]);
            await c.a.page.reload();
            await c.a.page.getByRole("heading", { name: /Cart: 2 Items/ }).waitFor({ timeout: PAGE_MS });
          },
        },
        {
          name: "A signs in and keeps the saved quantity and payment choice", part: "when", actor: "A",
          async run(s) {
            await signIn(c.a, c.sites, 5000, s);
            const result = await check(c.a, items, 4);
            if ((await savedCart(c.a, null)).length) throw new Error("the guest cart still holds items");
            return result;
          },
        },
        ...[c.b, c.a].map((x): Step => ({
          name: `${x.name} signs in on the same tab and sees only its cart`, part: "then", actor: "A",
          async run(s) {
            await leaveAccount(c.a, x === c.b ? c.a : c.b);
            await enterAccount(c.a, x, c.sites, s);
            return x === c.b ? check(x, [items[2]!], 1) : check(x, items, 4);
          },
        })),
      ];
    },
  },
  {
    v: "m", title: "change the cart in the drawer and empty it", roles: { a: "edits the cart" },
    steps(c) {
      const drawer = () => c.a.page.getByTestId("cart-drawer");
      let total = 0;
      return [
        holdsCredits(c, c.a, 10000),
        {
          name: "A adds two items, removes one in the drawer and asks for another copy", part: "when", actor: "A",
          async run(s) {
            const items = await cartItems(c.sites, c.item.contract, [2, 1]);
            for (const [n, item] of items.entries()) {
              await c.a.page.goto(itemUrl(c.sites, item));
              await c.a.page.getByTestId("cta-add-to-cart").click({ timeout: PAGE_MS });
              await drawer().getByTestId("cart-drawer-line").nth(n).waitFor({ timeout: PAGE_MS });
            }
            await s.shot("both items in the drawer");
            await drawer().getByRole("button", { name: /^Remove / }).last().click();
            await drawer().getByRole("heading", { name: "Shopping Cart (1)" }).waitFor({ timeout: PAGE_MS });
            const unit = priceIn(await text(c.a.page, "cart-drawer-total"));
            await drawer().getByRole("button", { name: /^Increase quantity/ }).click();
            await drawer().getByRole("heading", { name: "Shopping Cart (2)" }).waitFor({ timeout: PAGE_MS });
            total = priceIn(await text(c.a.page, "cart-drawer-total"));
            if (total !== unit * 2) throw new Error(`One copy was ${unit} Credits and two are ${total}`);
            return `${total} Credits for two copies`;
          },
        },
        {
          name: "The cart has the same two copies and total", part: "then", actor: "A",
          async run() {
            await drawer().getByRole("link", { name: "Go to cart" }).click();
            await c.a.page.getByRole("heading", { name: /Cart: 2 Items/ }).waitFor({ timeout: PAGE_MS });
            await c.a.page.getByTestId("total-credits").waitFor({ timeout: PAGE_MS });
            const page = await text(c.a.page, "total-credits");
            if (await lines(c.a).count() !== 1 || priceIn(page) !== total) throw new Error(`The cart shows ${await lines(c.a).count()} lines and “${page}” for a drawer total of ${total} Credits`);
          },
        },
        {
          name: "A clears the cart and goes back to browsing", part: "then", actor: "A",
          async run(s) {
            await c.a.page.getByRole("button", { name: "Clear cart" }).click();
            const empty = c.a.page.getByTestId("cart-empty");
            await empty.waitFor({ timeout: PAGE_MS });
            if (await payAny(c.a).count() || await lines(c.a).count()) throw new Error("the empty cart still has lines or a button to pay");
            await s.shot("the empty cart");
            await empty.getByRole("link").click();
            await c.a.page.waitForURL(/\/shop\/items/, { timeout: PAGE_MS });
          },
        },
      ];
    },
  },
]);

const twoPayments = (v: "c" | "h"): Variant => ({
  v, ...(v === "h" ? { localOnly: true, title: "reloaded after the first of two payments" } : { title: "two payments, and the second fails" }), roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone",
  ...(v === "c" ? { staged: "Nothing can be bought without gas, so this goes up to the first payment." } : {}),
  steps(c) {
    let before = 0n;
    let listed!: ItemRow;
    let sent: () => Hex[];
    // Either can be paid first. With both permissions on, each is one request.
    const [fromStore, permission, listing]: Stops[] = [buysNew(c.a.address, [{ item: c.item, price: c.price }]), letsSpendMana(MARKETPLACE, c.price), (asked) => accepts("listing", [{ asset: asItem(listed), price: c.price }], false)(asked)];
    const payments = inAnyOrder(fromStore!, listing!);
    /** The payment that A said no to, which is the one that Resume has to ask for. */
    let unpaid!: Stops;
    const saysNo: Stops = (asked) => {
      const said = payments[1]!(asked);
      unpaid = asked.call!.name === "buy" ? fromStore! : listing!;
      return said;
    };
    return [
      manaPermission(c, c.a, STORE, "the Collection Store", true),
      ...(c.gas ? [manaPermission(c, c.a, MARKETPLACE, "the marketplace", true)] : []),
      {
        name: "A puts in the cart two items sold in two ways", part: "given",
        actor: "A",
        async run(s) {
          listed = await pick(c.sites, `item for ${c.price} MANA that a creator's listing sells`, "isOnSale=true&first=200", (r) => r.priceCurrency === "MANA" && !!r.tradeId && r.available > 0 && r.price === String(parseEther(c.price)));
          await fillCart(c.a.page, c.sites, [c.item, asItem(listed)], s);
        },
      },
      {
        name: "A pays the first, and says no to the second", part: "when",
        actor: "A",
        stops: either(fromStore!, permission!, listing!),
        // One that sends nothing declines the first, and the Shop can go on to the second and its permission.
        asks: c.gas ? [payments[0]!, saysNo] : inAnyOrder(fromStore!, permission!, listing!),
        async run(s) {
          if (v === "h") before = (await fundsOf(c.chain, c.a.address)).mana;
          sent = sentFromNow(c.a);
          await appears(c.a.page, s, payAll(c.a));
          await s.shot("the cart, before paying");
          if (c.gas) {
            let payment = 0;
            c.a.wallet.refuses = () => ++payment > 1;
          }
          await payAll(c.a).click();
          const failed = c.a.page.getByTestId("cart-checkout").filter({ has: c.a.page.getByTestId("buy-error") });
          await appears(c.a.page, s, failed, 4 * PAGE_MS);
          await s.shot("what the Shop says of the payment that failed");
          await failed.getByRole("button", { name: "Cancel", exact: true }).click();
          await appears(c.a.page, s, c.a.page.getByTestId("resume-checkout"));
          await s.shot("the cart, with one paid and one to pay");
        },
      },
      ...(v === "h" ? [{
        name: "A reloads and sees one payment left, with just the first amount spent", part: "then", actor: "A",
        async run(s) {
          await c.a.page.reload();
          await appears(c.a.page, s, c.a.page.getByTestId("resume-checkout"));
          const spent = before - (await fundsOf(c.chain, c.a.address)).mana;
          if (spent !== parseEther(c.price)) throw new Error(`After reloading A has paid ${formatEther(spent)} MANA for one item`);
          await s.shot("the remaining payment after reloading");
          return `A paid ${formatEther(spent)} MANA before resuming`;
        },
      } satisfies Step] : []),
      {
        name: "“Resume” pays only the second", part: "then",
        actor: "A",
        asks: [(asked) => unpaid(asked)],
        async run(s) {
          await c.a.page.getByTestId("resume-checkout").click();
          await followPurchase(c.a.page, s, "success-done");
          const result = await gotEach(c, c.a, s, () => sent(), [c.item, asItem(listed)]);
          if (v === "h") {
            const spent = before - (await fundsOf(c.chain, c.a.address)).mana;
            if (spent !== 2n * parseEther(c.price)) throw new Error(`A paid ${formatEther(spent)} MANA for the two items`);
            return `${result} for ${formatEther(spent)} MANA in all`;
          }
          return result;
        },
      },
    ];
  },
});

export const paidReprice = (c: Context) => repriceCart(c, true);

function repriceCart(c: Context, paid: boolean): Step[] {
  let items!: Item[];
  let rows!: SavedLine[];
  const page = c.a.page;
  const amount = async (wei: bigint) => {
    const label = await text(page, "pay-with-mana");
    const shown = /[0-9][0-9.,]*/.exec(label)?.[0]?.replaceAll(",", "");
    if (!shown || parseEther(shown) !== wei) throw new Error(`The cart shows “${label}” for ${formatEther(wei)} MANA`);
    return label;
  };
  const total = 2n * parseEther(c.price);
  let realPrice!: () => Promise<void>;
  let mana!: bigint;
  let credits!: number;
  const setup: Step[] = paid ? [
    manaPermission(c, c.a, STORE, "the Collection Store", true),
    {
      name: "A adds two Store items at 1 and 2 MANA. The page initially shows a simulated 1 MANA for the second", part: "given", actor: "A",
      async run(s) {
        if (!c.gas || parseEther(c.price) !== parseEther("1")) throw new Waiting("This local cart needs the 1 MANA base price");
        const rows = await catalogue(c.sites, "contractAddress=" + c.item.contract + "&isOnSale=true&first=100");
        items = ["1", "2"].map(price => {
          const row = rows.find(r => lower(r.contractAddress) === lower(c.item.contract) && r.available > 0 && !r.tradeId &&
            r.priceCurrency === "MANA" && r.price === String(parseEther(price)));
          if (!row) throw new Waiting("Two Store items in the configured collection at 1 and 2 MANA");
          return { contract: c.item.contract, itemId: row.itemId };
        });
        if (items[0]!.itemId === items[1]!.itemId) throw new Error("The Store returned the same item twice");
        mana = (await fundsOf(c.chain, c.a.address)).mana;
        credits = await creditsOf(c.a.key, c.a.address, c.sites);
        if (!credits || mana < parseEther("3")) throw new Waiting("A needs local Credits and 3 MANA");
        realPrice = await stagePrice(page, items[1]!, { tenths: 5 });
        await fillCart(page, c.sites, items, s);
      },
    },
  ] : [
    holdsCredits(c, c.a, 100000),
    seesFunds(c, c.a, "5"),
    seesPermission(c, c.a, STORE, "the Collection Store"),
    filled(c, c.a, found => (items = found), 2, [1, 1], true),
  ];
  const changes: Step[] = [
    {
      name: "A switches from MANA to Credits and sees the total before paying", part: "when", actor: "A",
      async run(s) {
        rows = await savedCart(c.a, c.a);
        await saveCart(c.a, c.a, rows.map((row) => ({ ...row, method: "mana" })));
        await page.reload();
        await appears(page, s, payAll(c.a));
        await amount(total);
        const pay = page.getByTestId("pay-with-credits");
        await pay.click({ timeout: PAGE_MS });
        await appears(page, s, page.getByTestId("cart-repriced"));
        if (await page.getByTestId("cart-checkout").isVisible() || !(await pay.isEnabled())) throw new Error("A cannot review and confirm the Credits total");
        await s.shot("the new Credits total awaiting another press");
        return (await pay.innerText()) + " — " + await text(page, "cart-repriced");
      },
    },
    {
      name: "One price rises as A switches back to MANA and the cart waits for another press", part: "then", actor: "A",
      async run(s) {
        await appears(page, s, payAll(c.a));
        await amount(total);
        const restore = paid ? undefined : await stagePrice(page, items[0]!, { tenths: 12 });
        if (paid) await realPrice();
        try {
          await Promise.all([
            page.waitForResponse((response) => OFFERS.test(new URL(response.url()).pathname) && response.ok(), { timeout: PAGE_MS }),
            payAll(c.a).click(),
          ]);
          const accept = page.getByRole("button", { name: "Accept the changes" });
          await appears(page, s, accept.or(page.getByTestId("cart-repriced")).first());
          if (await page.getByTestId("cart-checkout").isVisible()) throw new Error("Checkout started before A accepted the new total");
          if (await accept.isVisible()) {
            if (await payAny(c.a).count()) throw new Error("A can pay before accepting the change");
            await s.shot("the price change before A accepts it");
            await accept.click();
          }
          await appears(page, s, payAll(c.a));
          return await amount(paid ? parseEther("3") : total * 11n / 10n);
        } finally { await restore?.(); }
      },
    },
  ];
  if (!paid) return [...setup, ...changes,
    {
      name: "With the same MANA total on screen, A can go straight to the wallet", part: "then", actor: "A",
      stops: (asked) => buysNew(c.a.address, items.map((item) => ({ item, price: c.price })))(asked),
      async run(s) {
        await saveCart(c.a, c.a, rows.map((row) => ({ ...row, method: "credits" })));
        await page.reload();
        await appears(page, s, payAll(c.a));
        await amount(total);
        await payCart(page, "mana", s);
      },
    },
  ];
  return [...setup, ...changes, ...paysAll(c, c.a, () => items, false, ["1", "2"]), {
    name: "A paid 3 MANA once and spent no Credits", actor: "Chain", part: "then",
    async run() {
      const spent = mana - (await fundsOf(c.chain, c.a.address)).mana;
      const used = credits - await creditsOf(c.a.key, c.a.address, c.sites);
      if (spent !== parseEther("3") || used !== 0) throw new Error(`The cart took ${formatEther(spent)} MANA and ${used} Credits`);
    },
  }];
}

const WRONG = variants("UC-08", "A cart with something wrong", [
  {
    v: "a", title: "one item sold out or was taken down", roles: { a: fillsAndPays }, sends: "alone",
    note: "Staged: the site's answer that one of the items is no longer on sale.",
    steps(c) {
      let items!: Item[];
      let token!: Token;
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        filled(c, c.a, (i) => (items = i)),
        {
          name: "One of the items goes, and A opens the cart again", part: "when",
          actor: "A",
          async run(s) {
            await restage(c.a.page, items[0]!, "gone");
            await c.a.page.reload();
            await c.a.page.locator("article.shop-cartline[data-unavailable]").waitFor({ timeout: PAGE_MS });
            await s.shot("the cart, with the item that is gone");
            return mustSay((await c.a.page.locator("article.shop-cartline[data-unavailable] .shop-cartline__unavailable").innerText()).trim(), /no longer available|out of stock/i);
          },
        },
        {
          name: "A goes on with the other one, and pays only for it", part: "then",
          actor: "A",
          stops: (asked) => buysNew(c.a.address, [{ item: items[1]!, price: c.price }])(asked),
          async run(s) {
            const accept = c.a.page.getByRole("button", { name: "Accept the changes" });
            // The cart works its total out again first.
            const ready = (what: Locator) => what.first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
            await ready(accept.or(payAll(c.a)));
            if (await accept.isVisible()) {
              await s.shot("the cart, before accepting the changes");
              await accept.click();
            }
            if (!(await ready(payAll(c.a)))) {
              s.note("The cart can't be paid until the item that is gone is removed");
              await c.a.page.locator("article.shop-cartline[data-unavailable]").getByRole("button", { name: /remove/i }).click();
            }
            const { minted, spent } = await purchase(c, s, 1, () => pays(c.a, s));
            token = minted[0]!;
            if (minted[0]!.itemId !== items[1]!.itemId) throw new Error(`A got item ${minted[0]!.itemId}, not ${items[1]!.itemId}`);
            if (spent !== parseEther(c.price)) throw new Error(`A paid ${formatEther(spent)} MANA, not ${c.price}`);
            return `Paid ${c.price} MANA for the one that was left`;
          },
        },
        owned(c, c.a, () => token),
      ];
    },
  },
  {
    v: "b", title: "one item changed price", roles: { a: fillsAndPays },
    note: "Staged: the price that the site answers for one of the items. Its real price is the same, so the wallet's request has the real one.",
    steps(c) {
      let items!: Item[];
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        filled(c, c.a, (i) => (items = i)),
        {
          name: "One of the items goes up a little, and A opens the cart again", part: "when",
          actor: "A",
          async run(s) {
            await restage(c.a.page, items[0]!, { tenths: 12 });
            await c.a.page.reload();
            await c.a.page.getByRole("button", { name: "Accept the changes" }).waitFor({ timeout: PAGE_MS });
            await s.shot("the cart, with the new price");
            if (await payAny(c.a).count()) throw new Error("the cart can be paid before A accepts the new price");
            return mustSay((await lines(c.a).allInnerTexts()).join(" ").replace(/\s+/g, " ").match(/Price changed[^.]*\.\d* [A-Z]+|Price changed.*?(MANA|Credits)\b.*?(MANA|Credits)/)?.[0] ?? "nothing about the price", /Price changed/);
          },
        },
        {
          name: "A accepts the changes, and can pay", part: "then",
          actor: "A",
          async run(s) {
            await c.a.page.getByRole("button", { name: "Accept the changes" }).click();
            await appears(c.a.page, s, payAll(c.a));
            const [total, wanted] = [/\d[\d.,]*/.exec(await text(c.a.page, "pay-with-mana"))?.[0] ?? "0", (parseEther(c.price) * 22n) / 10n];
            if (parseEther(total.replaceAll(",", "")) !== wanted) throw new Error(`the cart asks for ${total} MANA, not ${formatEther(wanted)}`);
            return `The cart can be paid at the new total, ${total} MANA`;
          },
        },
      ];
    },
  },
  twoPayments("c"),
  {
    v: "d", title: "a resale saved from before", roles: { a: "opens an old cart" },
    note: "Staged: the browser's saved cart holds a resale, as one from before resales left the cart would.",
    steps: (c) => [
      {
        name: "A has a cart from before, with a resale in it", part: "given",
        actor: "A",
        async run(s) {
          await fillCart(c.a.page, c.sites, [c.item], s);
          const [resale] = await resales(c.sites);
          if (!resale) throw new Error("the site has no resale today");
          const kept = await c.a.page.evaluate(({ contract, tokenId, name }) => {
            const key = Object.keys(localStorage).find((k) => k.startsWith("dcl-shop-cart:v1:") && localStorage.getItem(k)!.includes("itemId"));
            if (!key) return null;
            const cart = JSON.parse(localStorage.getItem(key)!) as { lines: Record<string, unknown>[] };
            const [line] = cart.lines as { asset: { chainId: number; contract: string }; display: Record<string, unknown> }[];
            const id = `resale-${tokenId}`;
            cart.lines = [{ ...line!, id, method: null, seen: null, quantity: 1, asset: { ...line!.asset, contract, token: { kind: "token", tokenId } }, listing: { acquisition: "trade" }, display: { ...line!.display, name, href: `/shop/token/${contract}/${tokenId}` } }];
            localStorage.setItem(key, JSON.stringify(cart));
            return name;
          }, { contract: lower(resale.nft.contractAddress), tokenId: resale.nft.tokenId, name: resale.nft.name });
          if (!kept) throw new Error("the browser keeps no cart");
          return `“${kept}”, on sale by its owner`;
        },
      },
      {
        name: "The cart says that it is bought on its own page, and sells nothing", part: "then",
        actor: "A",
        async run() {
          await c.a.page.goto(`${c.sites}/shop/cart`);
          const note = lines(c.a).getByText(/own page/);
          await note.first().waitFor({ timeout: PAGE_MS });
          if (await payAny(c.a).count()) throw new Error("the cart can be paid");
          return mustSay((await note.first().innerText()).replace(/\s+/g, " "), /bought on its own page/);
        },
      },
    ],
  },
  {
    v: "e", title: "a new item on Ethereum saved from before", roles: { a: "opens an old cart" },
    note: "Staged: the browser's saved cart holds a new item on Ethereum, which the Shop doesn't sell.",
    steps: (c) => [
      {
        name: "A has a cart from before, with an item on Ethereum in it", part: "given",
        actor: "A",
        async run(s) {
          await fillCart(c.a.page, c.sites, [c.item], s);
          const row = await pick(c.sites, "item on Ethereum", "network=ETHEREUM&first=50", (r) => r.category === "wearable");
          const kept = await c.a.page.evaluate(({ contract, itemId, name, chainId }) => {
            const key = Object.keys(localStorage).find((k) => k.startsWith("dcl-shop-cart:v1:") && localStorage.getItem(k)!.includes("itemId"));
            if (!key) return null;
            const cart = JSON.parse(localStorage.getItem(key)!) as { lines: Record<string, unknown>[] };
            const [line] = cart.lines as { asset: { token: Record<string, unknown> }; display: Record<string, unknown> }[];
            cart.lines = [{ ...line!, id: `ethereum-${itemId}`, method: null, seen: null, quantity: 1, asset: { ...line!.asset, chainId, contract, token: { ...line!.asset.token, itemId } }, display: { ...line!.display, name, href: `/shop/item/${contract}/${itemId}` } }];
            localStorage.setItem(key, JSON.stringify(cart));
            return name;
          }, { ...asItem(row), name: row.name, chainId: SEPOLIA.chain.id });
          if (!kept) throw new Error("the browser keeps no cart");
          return `“${kept}”`;
        },
      },
      {
        name: "The cart says that the Shop can't sell it, and can't be paid", part: "then",
        actor: "A",
        async run() {
          await c.a.page.goto(`${c.sites}/shop/cart`);
          const note = lines(c.a).getByText(/can't be bought/);
          await note.first().waitFor({ timeout: PAGE_MS });
          if (await payAny(c.a).count()) throw new Error("the cart can be paid");
          return mustSay((await note.first().innerText()).replace(/\s+/g, " "), /can't be bought in the Shop/);
        },
      },
    ],
  },
  {
    v: "f", title: "more copies than it can sell", roles: { a: "changes the quantity" },
    note: "The browser starts with a saved quantity. A stock change is staged in the offer the cart reads.",
    steps(c) {
      let items!: Item[];
      const credits = () => c.a.page.locator('button[data-testid="pay-with-credits"]:enabled');
      const first = () => lineOf(c.a, items[0]!);
      return [
        holdsCredits(c, c.a, 100000),
        filled(c, c.a, (found) => (items = found), 2, [16, 15]),
        {
          name: "A can pay for 30 copies in one Credits payment", part: "when", actor: "A",
          async run() {
            const rows = await savedCart(c.a, c.a);
            await saveCart(c.a, c.a, rows.map((row) => ({ ...row, quantity: 15, method: "credits" })));
            await c.a.page.reload();
            await c.a.page.getByRole("heading", { name: /Cart: 30 Items/ }).waitFor({ timeout: PAGE_MS });
            await credits().waitFor({ timeout: PAGE_MS });
            return text(c.a.page, "pay-with-credits");
          },
        },
        {
          name: "A asks for a 31st copy and sees why it cannot be paid for in that group", part: "then", actor: "A",
          async run(s) {
            await first().getByRole("button", { name: /^More / }).click();
            await c.a.page.getByRole("heading", { name: /Cart: 31 Items/ }).waitFor({ timeout: PAGE_MS });
            const reason = first().getByText(/Too many items to pay with Credits/i);
            await reason.waitFor({ timeout: PAGE_MS });
            const words = (await reason.innerText()).trim();
            s.note(words);
            if (await credits().count()) throw new Error(`The cart still offers payment with Credits. It says “${words}”`);
            await s.shot("the reason for splitting the order");
            await first().getByRole("button", { name: /^Fewer / }).click();
            await credits().waitFor({ timeout: PAGE_MS });
            return words;
          },
        },
        {
          name: "The offer the cart reads is staged with 14 copies left, so A lowers the quantity", part: "then", actor: "A",
          async run(s) {
            await stage(c.a.page, OFFERS, (body) => ({
              ...body, offers: (body.offers as { asset?: { token?: { itemId?: string } } }[]).map((o) =>
                o.asset?.token?.itemId === items[0]!.itemId ? { ...o, available: 14 } : o),
            }));
            await c.a.page.reload();
            const reason = first().getByText(/Only 14 left|Not enough left for this quantity/i);
            await reason.waitFor({ timeout: PAGE_MS });
            s.note((await reason.innerText()).trim());
            if (await payAny(c.a).count()) throw new Error("the cart offers payment for 15 copies when only 14 are left");
            await s.shot("stock below the saved quantity");
            await first().getByRole("button", { name: /^Fewer / }).click();
            await c.a.page.getByRole("heading", { name: /Cart: 29 Items/ }).waitFor({ timeout: PAGE_MS });
            await credits().waitFor({ timeout: PAGE_MS });
            if (await first().getByRole("button", { name: /^More / }).isEnabled()) throw new Error("A can ask for more copies than are left");
          },
        },
      ];
    },
  },
  {
    v: "g", title: "another way to pay, and a new total", roles: { a: fillsAndPays },
    note: "The balance, permission and one price change are staged in the browser.",
    steps: c => repriceCart(c, false),
  },
  needsGas(twoPayments("h"), "a run that pays the first group before the cart is reloaded"),
]);

const buysPack = "buys a pack";
/** The packs that can be pressed. */
const packs = (x: Person) => x.page.getByRole("button", { name: /buy|credits/i }).and(x.page.locator("main button:not([disabled])"));
const CREDITS = [
  ...variants("UC-09", "Buy a pack of Credits", [
    {
      v: "a", title: "cards are paused", roles: { a: buysPack }, signedOut: ["a"],
      steps: (c) => [
        cardsPaused(c),
        {
          name: "A opens Buy Credits without signing in", part: "given",
          actor: "A",
          async run() {
            await c.a.page.goto(`${c.sites}/shop/credits`);
            await c.a.page.getByRole("main").first().waitFor({ timeout: PAGE_MS });
            await c.a.page.waitForTimeout(3000);
            return `Its buttons: ${(await c.a.page.getByRole("main").first().getByRole("button").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).join(", ") || "none"}`;
          },
        },
        {
          name: "A presses a pack", part: "when",
          actor: "A",
          async run(s) {
            const from = c.a.page.url();
            await packs(c.a).first().click({ timeout: PAGE_MS });
            await c.a.page.waitForTimeout(4000);
            await s.shot("after pressing it");
            const to = new URL(c.a.page.url());
            if (/\/auth\/login/.test(to.pathname)) {
              await passLogin(c.a, s);
              return `It asks to sign in, and comes back to ${new URL(c.a.page.url()).pathname}`;
            }
            if (to.href !== from) throw new Error(`it goes to ${to.origin}${to.pathname}`);
            return "It stays on the page";
          },
        },
        {
          name: "Signed in, the page says that cards are paused and sells no pack", part: "then",
          actor: "A",
          async run() {
            if (!(await c.a.page.getByRole("button", { name: /^Account: / }).count())) throw new Error("A isn't signed in");
            await c.a.page.goto(`${c.sites}/shop/credits`);
            const paused = c.a.page.getByText(/by card is paused/).first();
            await paused.waitFor({ timeout: PAGE_MS });
            if (await packs(c.a).count()) throw new Error(`it still sells ${await packs(c.a).count()} packs`);
            return mustSay((await paused.innerText()).replace(/\s+/g, " "), /by card is paused/);
          },
        },
      ],
    },
    {
      v: "b", title: "the mock card", roles: { a: "a new account, which is given a pack" }, newcomer: true, pending: mockCardProblem,
      note: "The tests ask the site for the pack themselves: its page only sells them by a real card.",
      steps(c) {
        let had = NaN;
        let pack!: { id: string; credits: number };
        const shown = async () => figure(await text(c.a.page, "navbar-credits"));
        return [
          {
            name: "A sees how many Credits it has", part: "given",
            actor: "A",
            async run() {
              await c.a.page.goto(`${c.sites}/shop/credits`);
              had = await shown();
              return `${had} Credits`;
            },
          },
          {
            name: "The mock card gives A the smallest pack", part: "when",
            actor: "A",
            async run() {
              const sold = await shopApi<{ packs: (typeof pack)[] }>(c.sites, "packs");
              if (!sold?.packs.length) throw new Error("the site has no packs");
              pack = sold.packs.reduce((least, p) => (p.credits < least.credits ? p : least));
              await signedPost(c.a.key, `${c.sites}/credits/packs/${pack.id}/mock-purchase`, {});
              return `${pack.credits} Credits`;
            },
          },
          {
            name: "A's Credits went up by the pack", part: "then",
            actor: "A",
            async run(s) {
              await c.a.page.reload();
              await s.wait("the page to show them", async () => ((await shown()) === had + pack.credits ? true : undefined), PAGE_MS);
              return `From ${had} to ${had + pack.credits}`;
            },
          },
        ];
      },
    },
    ...PACK_BY_CARD,
  ]),
  ...variants("UC-09", "Buy a pack of Credits", [
    PACK_LATER,
    {
      v: "h", title: "a pending order, signed out and as someone else", localOnly: true,
      roles: { a: "returns to a pack order", b: "signs in on the same tab" }, signedOut: ["b"],
      steps(c) {
        const tab = c.a;
        let order!: string;
        const path = (url: URL) => url.pathname.endsWith("/pack-orders/" + order) || url.pathname.endsWith("/credits/orders/" + order);
        const link = () => `${c.sites}/shop/credits?order=${encodeURIComponent(order)}`;
        const read = async () => Promise.all(([c.a, c.b] as const).map(async (x) => {
          const grants = await grantsOf(c.grantsPort, x === c.a ? "A" : "B");
          if (grants === null) throw new Waiting("the read-only local grant counts for A and B");
          return { grants, credits: await creditsOf(x.key, x.address, c.sites) };
        }));
        let before!: Awaited<ReturnType<typeof read>>;
        const check = async () => {
          const after = await read();
          return after.map(({ grants, credits }, i) => {
            const had = before[i]!;
            const said = `${i ? "B" : "A"} has ${credits} Credits and ${grants} grants`;
            if (credits !== had.credits || grants !== had.grants) throw new Error(`${said}, previously ${had.credits} Credits and ${had.grants} grants`);
            return said;
          }).join(". ");
        };
        return [
          {
            name: "A has a credited pack and both accounts have a known balance and grant count", part: "given", actor: "A",
            async run() {
              before = await read();
              const { orders } = await signedGet<{ orders: { id: string; status: string }[] }>(tab.key, `${c.sites}/shop-api/v1/users/${lower(tab.address)}/credit-orders`);
              const pack = orders.find((o) => o.status === "credited");
              if (!pack?.id || !before[0]!.grants) throw new Waiting("a local pack order credited to A with its grant");
              order = pack.id;
              return before.map((b, i) => `${i ? "B" : "A"} has ${b.credits} Credits and ${b.grants} grants`).join(". ");
            },
          },
          {
            name: "Only A's pending order answer is staged, and the page says the Credits are on the way", part: "when", actor: "A",
            async run(s) {
              const { page } = tab;
              let polls = 0;
              const answer = guarded(async (route) => {
                if (route.request().method() !== "GET") return route.fallback();
                polls++;
                return route.fulfill({ json: { status: "crediting", creditsGranted: 0 } });
              });
              await page.route(path, answer);
              try {
                await page.goto(link());
                await appears(page, s, page.getByTestId("credits-pending"), 2 * PAGE_MS);
                if (!polls) throw new Error("The Shop did not check the pending order");
                return mustSay(await text(page, "credits-pending"), /on the way/i);
              } finally { await page.unroute(path, answer); }
            },
          },
          {
            name: "Signed out, A is asked to use the same account", part: "then", actor: "A",
            async run(s) {
              await leaveAccount(tab, tab);
              await tab.page.goto(link());
              const error = tab.page.getByTestId("credits-error");
              const account = tab.page.getByRole("button", { name: /^Account: / }).first();
              await appears(tab.page, s, error);
              if (await account.isVisible()) throw new Error("The Credits page shows a signed-in account after the wallet locked");
              return mustSay(await text(tab.page, "credits-error"), /sign in again with the same account/i);
            },
          },
          {
            name: "B returns to the order and gets no Credits", part: "then", actor: "A",
            async run(s) {
              await enterAccount(tab, c.b, c.sites, s);
              await tab.page.goto(link());
              await appears(tab.page, s, tab.page.getByTestId("credits-error"));
              s.note(mustSay(await text(tab.page, "credits-error"), /couldn.t find that Credits purchase for this account/i));
              return check();
            },
          },
          ...[false, true].map((again): Step => ({
            name: again ? "A visits again and neither balance nor grant count changes" : "A returns to the credited order with both balances and grant counts unchanged",
            part: "then", actor: "A",
            async run(s) {
              if (!again) {
                await leaveAccount(tab, c.b);
                await enterAccount(tab, tab, c.sites, s);
              }
              const [response] = await Promise.all([
                tab.page.waitForResponse((r) => path(new URL(r.url())) && r.request().method() === "GET" && r.ok(), { timeout: PAGE_MS }),
                tab.page.goto(link()),
              ]);
              if ((await response.json()).status !== "credited") throw new Error("The local server did not confirm the credited order");
              await appears(tab.page, s, tab.page.getByTestId("credits-success"));
              return check();
            },
          })),
        ];
      },
    },
  ]),
  ...variants("UC-10", "Receive Credits from the team", [
    waits("a", "a wallet account", "a grant from the team's internal tool", "A has an account", "Someone on the team grants Credits to A", "A's balance goes up, and the bell says so once", { a: "receives them" }),
    byEmail("b", "an email account", `${INBOX}; a grant from the team's internal tool`, ["A signs in with the code from the email", "Someone on the team grants Credits to A", "A's balance goes up, and the bell says so once"], "receives them"),
  ]),
];

export const CART_AND_CREDITS: readonly Scenario[] = [...CART, ...WRONG, ...CREDITS];
