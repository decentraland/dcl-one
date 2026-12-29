// The catalogue's cart and Credits areas.
import type { Locator } from "playwright-core";
import { formatEther, parseEther, type Hex } from "viem";
import { passLogin, sentFromNow } from "./actor.mts";
import { asItem, byEmail, DOLLARS, INBOX, later, manaPermission, mustSay, owned, pick, seesFunds, seesPermission, STAGED_FUNDS, STAGED_PERMISSION, STRIPE, variants, waits } from "./case.mts";
import { mintsIn, succeeded, type Minted } from "./chain.mts";
import { CHAIN_MS, CREATOR_NOTICE, creditsDown, eachOf, hasCredits, lower, PAGE_MS, inMyItems, purchase, topBar, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { appears, catalogue, figure, fillCart, followPurchase, itemsAt, payCart, priceIn, resales, shopApi, text, type Item, type ItemRow, type Token } from "./shop.mts";
import type { Stops, StepTools } from "./evidence.mts";
import { asksForCredits, holdsCredits, STAGED_CREDIT, STAGED_CREDITS } from "./cases-credits.mts";
import { creditsOff, mockCardProblem } from "./credits.mts";
import { fundsOf } from "./funding.mts";
import { SEPOLIA } from "./places.mts";
import { signedPost } from "./signed.mts";
import { restage } from "./stage.mts";
import { accepts, buysNew, buysWithCredits, either, inAnyOrder, letsSpendMana, MARKETPLACE, once, payment, STORE } from "./stops.mts";

const TWO = "Two items and not three: a run that sends nothing can't top the wallets up, and theirs covers no more.";
const lines = (x: Person) => x.page.locator("article.shop-cartline");
/** The cart's line of an item. */
const lineOf = (x: Person, i: Item) => lines(x).filter({ has: x.page.locator(`a[href*="/item/${i.contract}/${i.itemId}"]`) });
const payAll = (x: Person) => x.page.locator('[data-testid="pay-with-mana"]:not([disabled])');
/** Every button that would pay for the cart, whatever with. */
const payAny = (x: Person) => x.page.locator('button[data-testid^="pay-with-"]:not([disabled])');

/** Items of the harness's collection at its price, in the cart. */
const filled = (c: Context, x: Person, got: (items: Item[]) => void, count = 2): Step => ({
  name: `${x.name} puts ${count} items in the cart`, part: "given",
  actor: x.name,
  async run(s) {
    const items = await itemsAt(c.sites, c.item.contract, parseEther(c.price), count);
    got(items);
    await fillCart(x.page, c.sites, items, s);
    return `Items ${items.map((i) => i.itemId).join(", ")} of the collection`;
  },
});

/** Pays the open cart for `items`, all from the Collection Store. */
const paysAll = (c: Context, x: Person, items: () => Item[], first: boolean): Step[] => {
  let minted: Minted[] = [];
  const bar = topBar(c, x);
  const total = () => formatEther(parseEther(c.price) * BigInt(items().length));
  const permission: Stops = (asked) => letsSpendMana(STORE, total())(asked);
  const pays = (gas: boolean): Stops => (asked) => buysNew(x.address, items().map((item) => ({ item, price: c.price })), gas)(asked);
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
const CART = variants("UC-07", "Pay for several items at once", [
  {
    v: "a", title: "with MANA, first time", roles: { b: fillsAndPays }, missing: CREATOR_NOTICE, note: TWO, sends: "alone",
    steps(c) {
      let items!: Item[];
      return [manaPermission(c, c.b, STORE, "the Collection Store", false), filled(c, c.b, (i) => (items = i)), ...paysAll(c, c.b, () => items, true)];
    },
  },
  {
    v: "b", title: "with MANA, already authorized", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, note: TWO, sends: "alone",
    steps(c) {
      let items!: Item[];
      return [manaPermission(c, c.a, STORE, "the Collection Store", true), filled(c, c.a, (i) => (items = i)), ...paysAll(c, c.a, () => items, false)];
    },
  },
  {
    v: "c", title: "two copies of one item", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone",
    steps: (c) => [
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
    v: "d", title: "items sold in two ways, so two payments", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone",
    note: "One item is sold by the Collection Store and the other by a listing that its creator signed.",
    steps(c) {
      let listed!: ItemRow;
      let sent: () => Hex[];
      let had = 0n;
      const listedFor = (gas: boolean): Stops => (asked) => accepts("listing", [{ asset: asItem(listed), price: c.price }], gas)(asked);
      const [fromStore, permission, listing]: Stops[] = [buysNew(c.a.address, [{ item: c.item, price: c.price }]), letsSpendMana(MARKETPLACE, c.price), listedFor(false)];
      const byItself = once(listedFor(true));
      return [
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
  waits("f", "short of Credits", STRIPE, "A has too few Credits, and three items in the cart", "A buys a pack at the card page and comes back", "The cart is paid by itself", { a: fillsAndPays }),
  {
    v: "g", title: "signed out, so it asks to sign in and goes on", roles: { a: fillsAndPays }, signedOut: ["a"], missing: CREATOR_NOTICE, note: TWO, sends: "alone",
    steps(c) {
      let items!: Item[];
      return [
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
  byEmail("k", "an email account short of Credits", `${INBOX}; ${STRIPE}`, ["A signs in with the code from the email", "A buys a pack at the card page and comes back", "The cart is paid by itself"], fillsAndPays),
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
]);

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
  {
    v: "c", title: "two payments, and the second fails", roles: { a: fillsAndPays }, missing: CREATOR_NOTICE, sends: "alone",
    staged: "Nothing can be bought without gas, so this goes up to the first payment.",
    steps(c) {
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
        {
          name: "“Resume” pays only the second", part: "then",
          actor: "A",
          asks: [(asked) => unpaid(asked)],
          async run(s) {
            await c.a.page.getByTestId("resume-checkout").click();
            await followPurchase(c.a.page, s, "success-done");
            return gotEach(c, c.a, s, () => sent(), [c.item, asItem(listed)]);
          },
        },
      ];
    },
  },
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
]);

const buysPack = "buys a pack";
/** The packs that can be pressed. */
const packs = (x: Person) => x.page.getByRole("button", { name: /buy|credits/i }).and(x.page.locator("main button:not([disabled])"));
const CREDITS = [
  ...variants("UC-09", "Buy a pack of Credits", [
    {
      v: "a", title: "cards are paused", roles: { a: buysPack }, signedOut: ["a"],
      steps: (c) => [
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
    waits("c", "a Stripe test card", STRIPE, "A is on Buy Credits", "A picks a pack and pays with a test card", "The new balance shows, and the purchase is listed", { a: buysPack }),
    waits("d", "cancelled at the card page", STRIPE, "A is on Buy Credits", "A picks a pack and cancels at the card page", "“Payment canceled”, and nothing was charged", { a: buysPack }),
    waits("e", "a card that is declined", STRIPE, "A is on Buy Credits", "A pays with a card that is declined", "A is told, and nothing was charged", { a: buysPack }),
    byEmail("f", "an email account", `${INBOX}; ${STRIPE}`, ["A signs in with the code from the email", "A picks a pack and pays with a test card", "The new balance shows"], buysPack),
  ]),
  ...variants("UC-09", "Buy a pack of Credits", [
    waits("g", "an order left halfway goes on from Activity", STRIPE, "A left the card page with an order open", "A opens Activity and goes on with it", "The Credits arrive once", { a: buysPack }),
  ]),
  ...variants("UC-10", "Receive Credits from the team", [
    waits("a", "a wallet account", "a grant from the team's internal tool", "A has an account", "Someone on the team grants Credits to A", "A's balance goes up, and the bell says so once", { a: "receives them" }),
    byEmail("b", "an email account", `${INBOX}; a grant from the team's internal tool`, ["A signs in with the code from the email", "Someone on the team grants Credits to A", "A's balance goes up, and the bell says so once"], "receives them"),
  ]),
];

export const CART_AND_CREDITS: readonly Scenario[] = [...CART, ...WRONG, ...CREDITS];
