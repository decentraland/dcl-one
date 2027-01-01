// The catalogue's first area: a new item, bought from its creator.
import { copyPage } from "./watch.mts";
import { formatEther, parseEther } from "viem";
import { passLogin, switchAccount } from "./actor.mts";
import { fundsOf } from "./funding.mts";
import { asItem, byEmail, CREATOR, DOLLARS, errorSaid, fromStore, manaPermission, mustSay, needsGas, owned, pick, seesFunds, seesPermission, signsInByEmail, STAGED_FUNDS, STAGED_PERMISSION, variants, waits, WHO_PAID } from "./case.mts";
import { appears, buyButton, catalogue, choosesToPayFee, followPurchase, itemUrl, payButton, resales, reviewItem, text, type Item, type ItemRow, type Token } from "./shop.mts";
import { cardsPaused, ITEM_BY_CARD } from "./cases-card.mts";
import { WITH_BOTH, WITH_CREDITS } from "./cases-credits.mts";
import { COVER_EMAIL } from "./create.mts";
import { noReceipts } from "./card.mts";
import { about, asCreator, finds, listsInStore, notificationHat, OFF_SALE, ON_SALE, storePage, type Made } from "./creator.mts";
import { nowOnSale } from "./notifications.mts";
import { noGas } from "./given.mts";
import { EMOTES, buyOne, CREATOR_NOTICE, lower, notified, PAGE_MS, purchase, topBar, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { buysNew, letsSpendMana, payment, sellsNew, STORE, whenRelayIsDown } from "./stops.mts";
import { fakeRelay, OFFERS, realRelay, restage, stage, type Relayed } from "./stage.mts";

/** `relayOnly`: the wallet may not pay when the relay takes nothing, which is what one of the variants is about. */
const FIRST = (c: Context, relayOnly = false, starts = () => {}, x = c.b): Step[] => {
  let token!: Token;
  const pays = (gas: boolean) => buysNew(x.address, [{ item: c.item, price: c.price }], gas);
  const bar = topBar(c, x);
  return [
    manaPermission(c, x, STORE, "the Collection Store", false),
    {
      name: `${x.name} buys a new item with MANA, and is asked for a permission first`, part: "when",
      actor: x.name,
      stops: letsSpendMana(STORE, c.price),
      asks: [letsSpendMana(STORE, c.price), ...(relayOnly ? [pays(false)] : payment(pays))],
      async run(s) {
        starts();
        const bought = await buyOne(c, s, "mana", bar.during, x);
        token = bought.token;
        if (s.permissions() !== 1) throw new Error(`the Shop asked for ${s.permissions()} permissions, not one`);
        return bought.detail;
      },
    },
    bar.step,
    copyPage(c, x, () => token),
    owned(c, x, () => token),
  ];
};

/** A buys with the permission already given: one signature, or whatever `run` puts in its way. */
const AGAIN = (c: Context, item: () => Item, shelf?: string): Step[] => {
  let token!: Token;
  const bar = topBar(c, c.a);
  return [
    manaPermission(c, c.a, STORE, "the Collection Store", true),
    {
      name: "A buys a new item with MANA, with no permission asked", part: "when",
      actor: "A",
      stops: (asked) => buysNew(c.a.address, [{ item: item(), price: c.price }])(asked),
      async run(s) {
        const bought = await buyOne(c, s, "mana", bar.during, c.a, item());
        token = bought.token;
        if (s.permissions()) throw new Error(`the Shop asked for ${s.permissions()} permissions, not none`);
        return bought.detail;
      },
    },
    bar.step,
    copyPage(c, c.a, () => token, item),
    owned(c, c.a, () => token, shelf),
  ];
};

const price = (x: Person) => text(x.page, "item-price");

const one = "buys the item";
const WITH_MANA = variants("UC-01", "Buy a new item with MANA", [
  { v: "a", title: "first time, so the Shop asks for a permission", roles: { b: one }, missing: CREATOR_NOTICE, sends: "alone", steps: (c) => FIRST(c) },
  needsGas({
    v: "b", title: "right after giving the permission, only the relay pays the gas", roles: { b: one }, missing: CREATOR_NOTICE, sends: "alone",
    steps: (c) => {
      const gas = noGas(c.b);
      return [...FIRST(c, true, gas.from), gas.step];
    },
  }, WHO_PAID),
  { v: "c", title: "already authorized", roles: { a: one }, missing: CREATOR_NOTICE, sends: "alone", steps: (c) => AGAIN(c, () => c.item) },
  {
    v: "d", title: "the relay refuses, so the buyer chooses to pay the fee", roles: { a: one }, sends: "alone",
    note: "Staged: the relay's answer. The site's own relay is never asked.",
    steps: (c) => {
      let token!: Token;
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        {
          name: "A buys a new item, the relay refuses, and A chooses to pay the fee", part: "when",
          actor: "A",
          stops: buysNew(c.a.address, [{ item: c.item, price: c.price }], true),
          asks: whenRelayIsDown((gas) => buysNew(c.a.address, [{ item: c.item, price: c.price }], gas)),
          async run(s) {
            await fakeRelay(c.a, "refuses");
            const bought = await buyOne(c, s, "mana", (buy) => choosesToPayFee(c.a.page, s, () => c.a.wallet.sent.length, buy));
            token = bought.token;
            return bought.detail;
          },
        },
        copyPage(c, c.a, () => token),
        owned(c, c.a, () => token),
      ];
    },
  },
  {
    v: "e", title: "the relay doesn't answer, and “Check again” sends the same payment", roles: { a: one }, sends: "alone",
    note: "Staged: the relay doesn't answer.",
    staged: "The site's own relay is never asked, so nothing is charged.",
    steps: (c) => {
      let got: Relayed[];
      let token!: Token;
      const page = c.a.page;
      const again = page?.getByTestId("buy-modal-pending").getByRole("button", { name: "Check again" });
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        {
          name: "A buys a new item, and no answer comes back", part: "when",
          actor: "A",
          asks: [buysNew(c.a.address, [{ item: c.item, price: c.price }])],
          async run(s) {
            got = await fakeRelay(c.a, "silent");
            await reviewItem(page, c.sites, c.item, "mana", s);
            await payButton(page).click({ timeout: PAGE_MS });
            await appears(page, s, again);
            await s.shot("the purchase, not confirmed yet");
            if (got.length !== 1) throw new Error(`the page sent it ${got.length} times`);
            buysNew(c.a.address, [{ item: c.item, price: c.price }])(c.a.wallet.wanted.at(-1)!.asked);
            return mustSay(await text(page, "buy-modal-pending"), /confirm|answer/i);
          },
        },
        {
          name: "A presses “Check again”, and it sends the same signed payment", part: "then",
          actor: "A",
          async run(s) {
            const signed = c.a.wallet.wanted.length;
            await again.click();
            await s.wait("the page to send it again", async () => (got.length > 1 ? true : undefined), PAGE_MS);
            await s.screen();
            if (new Set(got.map((r) => r.data)).size !== 1) throw new Error("it sent another payment, not the same one");
            if (c.a.wallet.wanted.length !== signed) throw new Error("it asked the wallet to sign again");
            return "The same signature, so it can be charged once at most";
          },
        },
        ...(c.gas ? [
          {
            name: "The relay answers again, and A pays once, with that signature", part: "then",
            actor: "A",
            async run(s) {
              const { minted, spent } = await purchase(c, s, 1, async () => {
                await realRelay(c.a);
                await again.click();
                await followPurchase(page, s);
              });
              token = minted[0]!;
              if (spent !== parseEther(c.price)) throw new Error(`A paid ${formatEther(spent)} MANA, not ${c.price}`);
              return `Paid ${c.price} MANA for one token`;
            },
          } satisfies Step,
          copyPage(c, c.a, () => token),
          owned(c, c.a, () => token),
        ] : []),
      ];
    },
  },
  {
    v: "f", title: "A says no in the wallet, and can try again", roles: { a: one }, sends: "alone",
    steps(c) {
      let token!: Token;
      return [
        manaPermission(c, c.a, STORE, "the Collection Store", true),
        {
          name: "A presses Buy, and rejects the signature", part: "when",
          actor: "A",
          asks: [buysNew(c.a.address, [{ item: c.item, price: c.price }])],
          async run(s) {
            await reviewItem(c.a.page, c.sites, c.item, "mana", s);
            c.a.wallet.refuses = true;
            await payButton(c.a.page).click({ timeout: PAGE_MS });
            const words = await errorSaid(c.a, s);
            await s.shot("what the Shop says");
            return mustSay(words, /cancel|reject|declin/i);
          },
        },
        {
          name: "A tries again, and the wallet is asked again", part: "then",
          actor: "A",
          stops: buysNew(c.a.address, [{ item: c.item, price: c.price }]),
          async run(s) {
            await c.a.page.getByTestId("buy-modal").getByRole("button", { name: /try again|retry/i }).click();
            await appears(c.a.page, s, payButton(c.a.page));
            await s.shot("the purchase, open again");
            const bought = await purchase(c, s, 1, async () => {
              await payButton(c.a.page).click();
              await followPurchase(c.a.page, s);
            });
            token = bought.minted[0]!;
          },
        },
        copyPage(c, c.a, () => token),
      ];
    },
  },
  {
    v: "g", title: "not enough MANA", roles: { a: one },
    steps: (c) => {
      let row!: ItemRow;
      return [
        {
          name: "An item costs more MANA than A holds", part: "given",
          actor: "A",
          async run() {
            const { mana } = await fundsOf(c.chain, c.a.address);
            row = await pick(c.sites, "item that A can't afford", "isOnSale=true&first=200", (r) => fromStore(r) && BigInt(r.price) > mana && BigInt(r.price) < parseEther("100"));
            return `“${row.name}” costs ${formatEther(BigInt(row.price))} MANA, and A holds ${Number(formatEther(mana)).toFixed(3)}`;
          },
        },
        {
          name: "A presses Buy now, and can't pay with MANA", part: "then",
          actor: "A",
          async run(s) {
            const { page } = c.a;
            await page.goto(itemUrl(c.sites, asItem(row)));
            await buyButton(page).waitFor({ timeout: PAGE_MS });
            await s.shot("the item's page");
            await buyButton(page).click();
            const paused = page.getByText(/^Insufficient Funds/);
            await appears(page, s, page.getByTestId("pay-with-mana").or(paused).first());
            const words = (await page.getByTestId("buy-modal").innerText()).replace(/\s+/g, " ");
            if (await payButton(page).count()) throw new Error("Buy can be pressed");
            if (await paused.isVisible()) {
              if (!/MANA/.test(words)) s.note("The dialog only speaks of Credits: it doesn't say that the MANA in the wallet falls short");
              return `The Shop says “${(await paused.innerText()).replace(/\s+/g, " ")}”`;
            }
            return mustSay(words, /Not enough MANA/).replace(words, "Not enough MANA");
          },
        },
      ];
    },
  },
  {
    v: "h", title: "signed out, so it asks to sign in and comes back", roles: { a: one }, signedOut: ["a"],
    steps: (c) => [
      {
        name: "A sees the item's price without signing in", part: "given",
        actor: "A",
        async run() {
          await c.a.page.goto(itemUrl(c.sites, c.item));
          await c.a.page.locator('[data-testid="cta-sign-in"], [data-testid="cta-buy-now"]').first().waitFor({ timeout: PAGE_MS });
          return `The page shows ${await price(c.a)}`;
        },
      },
      {
        name: "A presses Buy now, and signs in", part: "when",
        actor: "A",
        async run(s) {
          await c.a.page.locator('[data-testid="cta-sign-in"], [data-testid="cta-buy-now"]').first().click();
          await passLogin(c.a, s);
        },
      },
      {
        name: "A is back on the item, and can buy it", part: "then",
        actor: "A",
        async run(s) {
          const at = new URL(c.a.page.url()).pathname;
          if (at !== new URL(itemUrl(c.sites, c.item)).pathname) throw new Error(`it came back to ${at}`);
          const open = c.a.page.getByTestId("buy-modal");
          await open.or(c.a.page.getByTestId("cta-buy-now")).first().waitFor({ timeout: PAGE_MS });
          await s.shot("back on the item");
          return (await open.isVisible()) ? "The purchase opens by itself" : "The purchase waits for another press on Buy now";
        },
      },
    ],
  },
  {
    v: "i", title: "an email account that holds MANA", roles: { a: `${one} with an email account` }, email: true, signedOut: ["a"], missing: CREATOR_NOTICE, staged: STAGED_FUNDS,
    steps: (c) => [signsInByEmail(c), seesFunds(c, c.a, "5"), ...FIRST(c, true, undefined, c.a)],
  },
  {
    v: "j", title: "an email account, and the relay refuses", roles: { a: `${one} with an email account` }, email: true,
    note: `Staged: the relay's answer. The site's own relay is never asked. ${STAGED_FUNDS} ${STAGED_PERMISSION}`,
    steps: (c) => [
      seesFunds(c, c.a, "5"),
      seesPermission(c, c.a, STORE, "the Collection Store"),
      {
        name: "A buys the item, the relay refuses to send it, and the Shop says that nothing was charged", part: "when",
        actor: "A",
        asks: [buysNew(c.a.address, [{ item: c.item, price: c.price }])],
        async run(s) {
          const got = await fakeRelay(c.a, "refuses");
          await reviewItem(c.a.page, c.sites, c.item, "mana", s);
          await payButton(c.a.page).click({ timeout: PAGE_MS });
          const words = await errorSaid(c.a, s);
          await s.shot("what the Shop says");
          if (got.length !== 1) throw new Error(`the page sent it ${got.length} times`);
          return mustSay(words, /nothing was (charged|sent)|not (been )?charged|weren['’]t charged/i);
        },
      },
    ],
  },
  byEmail("k", "a social account that holds MANA", "a social account the tests can use", ["A signs in with Google", "A buys the item with MANA, with no wallet window and no gas", "A owns the token"]),
  {
    v: "l", title: "an emote", roles: { a: one }, missing: CREATOR_NOTICE, sends: "alone",
    steps: (c) => {
      let item!: Item;
      return [
        {
          name: "An emote is on sale from its creator", part: "given",
          actor: "A",
          async run() {
            const row = await pick(c.sites, `emote for ${c.price} MANA`, "category=emote&isOnSale=true&first=100", (r) => fromStore(r) && r.price === String(parseEther(c.price)));
            item = asItem(row);
            return `“${row.name}” costs ${c.price} MANA`;
          },
        },
        ...AGAIN(c, () => item, EMOTES),
      ];
    },
  },
  waits("m", "with a creator's discount", `${CREATOR}; ${DOLLARS}`, "The creator has a discount on the item", "A buys it at the lower price", "A paid the discounted price"),
  waits("n", "priced in dollars and paid in MANA", DOLLARS, "The item has a price in dollars", "A buys it with MANA", "A paid that price at the rate of the moment"),
]);

const SHORT = variants("UC-04", "Not enough Credits, and no MANA to pay with", [
  {
    v: "a", title: "cards are paused", roles: { a: "a new account, with no Credits and no MANA" }, newcomer: true,
    steps: (c) => [
      cardsPaused(c),
      {
        name: "A presses Buy now with nothing to pay with", part: "when",
        actor: "A",
        async run(s) {
          await c.a.page.goto(itemUrl(c.sites, c.item));
          await buyButton(c.a.page).waitFor({ timeout: PAGE_MS });
          await s.shot("the item's page");
          await buyButton(c.a.page).click();
          await appears(c.a.page, s, c.a.page.getByTestId("buy-modal-card-closed"));
        },
      },
      {
        name: "The Shop says that cards are paused, and only offers to cancel", part: "then",
        actor: "A",
        async run() {
          const dialog = c.a.page.getByTestId("buy-modal");
          if (await payButton(c.a.page).count()) throw new Error("the dialog lets A buy");
          const said = mustSay(await text(c.a.page, "buy-modal-card-closed"), /by card is paused/);
          await dialog.getByRole("button", { name: "Cancel" }).click();
          await dialog.waitFor({ state: "hidden", timeout: 10_000 });
          return said;
        },
      },
    ],
  },
  ...ITEM_BY_CARD,
]);

const noBuy = async (x: Person) => {
  if (await buyButton(x.page).isVisible()) throw new Error("the page offers to buy it");
};
/** Long enough for the site to have seen an item off sale since someone asked about it. */
const WATCH_MS = 150_000;
const NOT_BOUGHT = variants("UC-05", "An item that can't be bought", [
  {
    v: "a", title: "it isn't on sale", roles: { a: "looks at the item" },
    steps: (c) => [{
      name: "A opens the page of an item that isn't on sale", part: "when",
      actor: "A",
      async run() {
        const row = await pick(c.sites, "item that isn't on sale", "isOnSale=false&first=60", (r) => r.available > 0 && !r.tradeId);
        await c.a.page.goto(itemUrl(c.sites, asItem(row)));
        await c.a.page.getByTestId("detail-not-for-sale").waitFor({ timeout: PAGE_MS });
        return `“${row.name}”`;
      },
    }, {
      name: "It says “Not for Sale”, and offers to be told when it is", part: "then",
      actor: "A",
      async run() {
        await noBuy(c.a);
        const form = c.a.page.getByTestId("notify");
        await form.waitFor({ timeout: PAGE_MS });
        return mustSay(await text(c.a.page, "detail-not-for-sale"), /not for sale/i);
      },
    }],
  },
  {
    v: "b", title: "it is sold out", roles: { a: "looks at the item" },
    steps: (c) => [{
      name: "A opens a sold-out item that nobody resells", part: "when",
      actor: "A",
      async run() {
        const reselling = new Set((await resales(c.sites)).map((r) => `${lower(r.nft.contractAddress)}:${r.nft.itemId}`));
        const row = await pick(c.sites, "sold-out item", "isSoldOut=true&first=60", (r) => r.available === 0 && !reselling.has(`${lower(r.contractAddress)}:${r.itemId}`));
        await c.a.page.goto(itemUrl(c.sites, asItem(row)));
        await c.a.page.getByTestId("out-of-stock").first().waitFor({ timeout: PAGE_MS });
        await noBuy(c.a);
        return mustSay(await text(c.a.page, "out-of-stock"), /out of stock/i);
      },
    }, {
      name: "One that someone resells isn't sold new, and Buy resale leads to the listing and its price", part: "then",
      actor: "A",
      async run(s) {
        let found: { item: Item; name: string; price: string } | undefined;
        for (const r of await resales(c.sites)) {
          const item = { contract: lower(r.nft.contractAddress), itemId: r.nft.itemId };
          const row = (await catalogue(c.sites, `contractAddress=${item.contract}&itemId=${item.itemId}`)).find((x) => x.itemId === item.itemId);
          if (row && row.available === 0 && r.order) found = { item, name: row.name, price: formatEther(BigInt(r.order.price)) };
          if (found) break;
        }
        if (!found) throw new Error("the site has no sold-out item with a resale today");
        await c.a.page.goto(itemUrl(c.sites, found.item));
        const open = c.a.page.getByTestId("buy-resale");
        await open.waitFor({ timeout: PAGE_MS });
        await noBuy(c.a);
        await s.shot("the item, which only a resale offers");
        await open.click();
        const listed = c.a.page.locator("#shop-resales").getByText(new RegExp(`(^|[^\\d.])${found.price.replace(".", "\\.")}([^\\d.]|$)`)).first();
        await listed.waitFor({ timeout: PAGE_MS });
        await listed.scrollIntoViewIfNeeded();
        return `“${found.name}” is listed for ${found.price} MANA`;
      },
    }],
  },
  {
    v: "c", title: "the creator's own item", roles: { a: "looks at the item that it made" }, ...asCreator(ON_SALE!), sends: undefined,
    steps: (c) => {
      let item!: Made;
      return [
        finds(c, ON_SALE!, i => item = i),
        {
          name: "A opens its page, which offers to manage the item and not to buy it", part: "then",
          actor: "A",
          async run(s) {
            const { page } = c.a;
            await page.goto(itemUrl(c.sites, item));
            const own = page.getByTestId("own-item-actions");
            // The page can offer to buy it until it knows whose item it is.
            await appears(page, s, own);
            await noBuy(c.a);
            if (await page.getByTestId("cta-add-to-cart").count()) throw new Error("the page offers to add A's own item to the cart");
            if (await own.getByTestId("own-item-list").count()) throw new Error("the page says that the item isn't on sale, and it is");
            const manages = own.getByTestId("own-item-remove").or(own.getByTestId("own-item-manage"));
            await manages.waitFor({ timeout: PAGE_MS });
            return `The page offers “${(await manages.innerText()).trim()}”`;
          },
        },
        {
          name: "A opens Remove from sale and closes it. The item stays on sale", part: "then",
          actor: "A",
          async run(s) {
            const { page } = c.a;
            const remove = page.getByTestId("own-item-remove");
            if (!(await remove.count())) return "A listing made elsewhere. The page leads to its collection instead";
            await remove.click();
            await page.getByTestId("remove-item-review").waitFor({ timeout: PAGE_MS });
            await s.shot("the review, before anything is removed");
            await page.getByTestId("remove-item-review").getByRole("button", { name: "Cancel", exact: true }).click();
            await page.getByTestId("remove-item").waitFor({ state: "hidden", timeout: PAGE_MS });
            await remove.waitFor({ timeout: PAGE_MS });
            return "Nothing was signed or sent";
          },
        },
      ];
    },
  },
  {
    v: "d", title: "its price can't be checked", roles: { a: "looks at the item" },
    note: "Staged: the site's answer about prices fails.",
    steps: (c) => {
      let restore: () => Promise<void>;
      return [{
        name: "A presses Buy now while prices can't be checked", part: "when",
        actor: "A",
        async run(s) {
          await c.a.page.goto(itemUrl(c.sites, c.item));
          await buyButton(c.a.page).waitFor({ timeout: PAGE_MS });
          restore = await stage(c.a.page, OFFERS, { status: 503 });
          await buyButton(c.a.page).click();
          const words = await errorSaid(c.a, s);
          if (await payButton(c.a.page).count()) throw new Error("Buy can be pressed");
          return mustSay(words, /can't be checked/i);
        },
      }, {
        name: "Prices come back, and A tries again", part: "then",
        actor: "A",
        async run(s) {
          await restore();
          await c.a.page.getByTestId("buy-modal").getByRole("button", { name: /try again|retry/i }).click();
          await appears(c.a.page, s, c.a.page.getByTestId("pay-with-mana"));
          return "The purchase opens with its price";
        },
      }];
    },
  },
  {
    v: "e", title: "it was reported as stolen", roles: { a: "looks at a token" },
    note: "Staged: the site's answer that the token was reported.",
    steps: (c) => [{
      name: "A opens the page of a token that was reported", part: "when",
      actor: "A",
      async run() {
        const [resale] = await resales(c.sites);
        if (!resale) throw new Error("the site has no resale today");
        await stage(c.a.page, /\/v1\/reported-tokens\//, (real) => ({ ...real, ok: true, data: { reported: true } }));
        await c.a.page.goto(`${c.sites}/shop/token/${resale.nft.contractAddress}/${resale.nft.tokenId}`);
        await c.a.page.getByTestId("token-reported").waitFor({ timeout: PAGE_MS });
        return mustSay(await text(c.a.page, "token-reported"), /reported as stolen/);
      },
    }, {
      name: "It offers no purchase and no offer", part: "then",
      actor: "A",
      async run() {
        const buy = c.a.page.locator('[data-testid="cta-buy-now"], [data-testid="cta-buy"]');
        if ((await buy.count()) && (await buy.first().isEnabled())) throw new Error("the page offers to buy it");
        if (await c.a.page.getByTestId("cta-make-offer").count()) throw new Error("the page offers to make an offer");
      },
    }],
  },
  needsGas({
    // Where the site can't send email, a wallet gets this notification once for each item: its second request for the same
    // item brings none. The usual B has used its turn up, and this B has one.
    otherBuyer: true,
    v: "f", title: "someone asks to be told, and it goes on sale", unfilmed: true, roles: { a: "sells its collection", b: "asks to be told" }, ...asCreator(OFF_SALE!),
    pending: async (sites, run) => (await asCreator(OFF_SALE!).pending!(sites, run)) ?? (await noReceipts()),
    steps: (c) => {
      let item!: Made;
      let asked = 0;
      let confirmed: Item | undefined;
      return [
        {
          name: "A owns the unlisted wearable in the dedicated collection", actor: "Chain", part: "given",
          async run() {
            item = await notificationHat(c.sites, c.a.address, c.chain);
            return "Item " + item.itemId;
          },
        },
        {
          name: "B checks the empty form and asks to be notified", part: "when",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            // The address is of the tests, and nothing that is pictured or filmed may show it.
            await page.addInitScript(COVER_EMAIL);
            await page.goto(itemUrl(c.sites, item));
            const [form, waiting] = [page.getByTestId("notify"), page.getByTestId("notify-subscribed")];
            const notice = c.notice;
            if (!notice) throw new Error("B's test wallet cannot check this notification");
            const target = { contract: item.contract, itemId: item.itemId };
            if (await notice.read(target) !== "absent" || await waiting.isVisible())
              throw new Error("B is already subscribed. The existing request was left untouched");
            await form.waitFor({ timeout: PAGE_MS });
            const field = form.getByRole("textbox");
            if (await field.inputValue() !== "") throw new Error("B's notification form must be empty");
            await field.fill(notice.email).catch(() => { throw new Error("Could not enter the test inbox"); });
            await s.shot("the email that B leaves");
            try {
              const [reply] = await Promise.all([
                page.waitForResponse(r => r.url() === c.sites + "/shop-api/v1/notify-requests" &&
                  r.request().method() === "POST" && r.request().frame() === page.mainFrame(), { timeout: PAGE_MS }),
                form.getByRole("button", { disabled: false }).click(),
              ]);
              const sent = reply.request().postDataJSON();
              if (reply.request().redirectedFrom() || reply.status() !== 201 || (await reply.json())?.ok !== true ||
                  sent.contractAddress.toLowerCase() !== target.contract || sent.itemId !== target.itemId ||
                  sent.chainId !== c.chain.chain.id || sent.email !== notice.email)
                throw new Error();
              confirmed = target;
            } catch {
              throw new Error("Reconcile B's item notification. The request was not confirmed");
            }
            await waiting.waitFor({ timeout: PAGE_MS });
            asked = Date.now();
            return `The page says “${await text(page, "notify-subscribed")}”`;
          },
        },
        {
          name: "A puts it on sale in My store, with one signature", part: "when",
          actor: "A",
          stops: about(() => item, (i) => sellsNew(i, 2, i.available)),
          async run(s) {
            // The site looks once a minute, and tells of what it saw off sale first.
            await c.a.page.waitForTimeout(Math.max(0, asked + WATCH_MS - Date.now()));
            return listsInStore(c, s, { name: item.name, credits: 2 });
          },
        },
        storePage(c, { name: OFF_SALE!, credits: 2 }),
        { ...notified(c, c.b, "the item is available", () => nowOnSale(item)),
          name: "B sees the item available in the bell. Email delivery is outside this check" },
        {
          name: "B clears the notification request for this item", part: "after", actor: "B", always: true, onFailure: "goes on",
          async run() {
            if (!confirmed) return "No confirmed request to clear";
            const target = confirmed;
            confirmed = undefined;
            try {
              const state = await c.notice!.read(target);
              if (state === "absent") return "No pending request remained";
              if (state === "pending" && await c.notice!.clear(target) === 1) return "Cleared B's confirmed request";
            } catch { /* Leave an uncertain outcome for the operator. */ }
            throw new Error("Reconcile B's item notification before another run");
          },
        },
      ];
    },
  }, `a pass that spends gas, and ${CREATOR}`),
  {
    v: "g", title: "a new item on Ethereum, which the Shop doesn't sell", roles: { a: "looks at the item" },
    steps: (c) => [{
      name: "Its page says “Not for Sale”, and offers no purchase and no cart", part: "then",
      actor: "A",
      async run() {
        const row = await pick(c.sites, "item on Ethereum", "network=ETHEREUM&first=50", (r) => r.category === "wearable");
        await c.a.page.goto(itemUrl(c.sites, asItem(row)));
        await c.a.page.getByTestId("detail-not-for-sale").waitFor({ timeout: PAGE_MS });
        await noBuy(c.a);
        if (await c.a.page.getByTestId("item-info").getByRole("button", { name: /cart/i }).count()) throw new Error("the page offers to add it to the cart");
        return `“${row.name}”. ${mustSay(await text(c.a.page, "detail-not-for-sale"), /not for sale/i)}`;
      },
    }],
  },
]);

const CHANGES = variants("UC-06", "Something changes while the purchase is open", [
  {
    v: "a", title: "the price", roles: { a: one },
    note: "Staged: the price that the site answers doubles. The item's real price is the same, so the Shop has to find out before the wallet signs.",
    steps: (c) => [
      {
        name: "A opens the purchase, and the price doubles", part: "given",
        actor: "A",
        async run(s) {
          const shown = await reviewItem(c.a.page, c.sites, c.item, "mana", s);
          await restage(c.a.page, c.item, { tenths: 20 });
          return `The purchase showed ${shown}`;
        },
      },
      {
        name: "A presses Buy, and the Shop shows the new price without asking the wallet", part: "when",
        actor: "A",
        async run(s) {
          const asked = c.a.wallet.wanted.length;
          await payButton(c.a.page).click({ timeout: PAGE_MS });
          await appears(c.a.page, s, c.a.page.getByTestId("price-changed"));
          await s.shot("the purchase, with the new price");
          if (c.a.wallet.wanted.length !== asked) throw new Error("the wallet was asked to pay before A saw the new price");
          const [told, amount] = [mustSay(await text(c.a.page, "price-changed"), /price .*changed/i), await text(c.a.page, "pay-with-mana-amount")];
          if (parseEther(amount.replaceAll(",", "")) !== parseEther(c.price) * 2n) throw new Error(`the purchase asks for ${amount} MANA, not twice ${c.price}`);
          return `${told}. It now costs ${amount} MANA`;
        },
      },
    ],
  },
  {
    v: "b", title: "it sells out or is taken down", roles: { a: one },
    note: "Staged: the site's answer that the item is no longer on sale.",
    steps: (c) => [
      {
        name: "A opens the purchase, and the item goes", part: "given",
        actor: "A",
        async run(s) {
          await reviewItem(c.a.page, c.sites, c.item, "mana", s);
          await restage(c.a.page, c.item, "gone");
        },
      },
      {
        name: "A presses Buy, and the Shop says that it is gone", part: "then",
        actor: "A",
        async run(s) {
          const asked = c.a.wallet.wanted.length;
          await payButton(c.a.page).click({ timeout: PAGE_MS });
          const words = await errorSaid(c.a, s);
          if (c.a.wallet.wanted.length !== asked) throw new Error("the wallet was asked to pay for it");
          return mustSay(words, /no longer available/);
        },
      },
    ],
  },
  {
    v: "c", title: "A switches the wallet to another account", roles: { a: one },
    steps: (c) => [
      {
        name: "A opens the purchase, and switches the wallet to another account", part: "when",
        actor: "A",
        async run(s) {
          await reviewItem(c.a.page, c.sites, c.item, "mana", s);
          await switchAccount(c.a, c.b.address);
          await c.a.page.waitForURL(/\/auth\/login/, { timeout: PAGE_MS });
          await c.a.page.getByTestId("login-page").waitFor({ timeout: PAGE_MS });
          return "The purchase closes, and the site asks the other account to sign in";
        },
      },
      {
        name: "A switches it back, signs in, and can buy again", part: "then",
        actor: "A",
        async run(s) {
          await switchAccount(c.a);
          await c.a.page.goto(itemUrl(c.sites, c.item));
          if (!(await c.a.page.getByRole("button", { name: /^Account: / }).waitFor({ timeout: 15_000 }).then(() => true, () => false))) {
            s.note("Switching back wasn't enough: A had to sign in again");
            await c.a.page.getByRole("button", { name: "Sign in" }).or(c.a.page.getByRole("link", { name: "Sign in" })).first().click();
            await passLogin(c.a, s);
          }
          await reviewItem(c.a.page, c.sites, c.item, "mana", s);
        },
      },
    ],
  },
]);

export const BUY_NEW: readonly Scenario[] = [...WITH_MANA, ...WITH_CREDITS, ...WITH_BOTH, ...SHORT, ...NOT_BOUGHT, ...CHANGES];
