// The catalogue's areas about what an account owns: buying a resale, selling, offers, transfers and permissions.
import { erc721Abi, formatEther, parseEther, type Hex } from "viem";
import { passLogin } from "./actor.mts";
import { byEmail, CREATOR, errorSaid, GAS, INBOX, later, manaPermission, mustSay, pick, TWO_DAYS, variants, waits } from "./case.mts";
import { issued, permissionsOn } from "./chain.mts";
import { fundsOf } from "./funding.mts";
import { givenBy, lower, notForSale, PAGE_MS, topBar, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { acceptOffer, appears, buyButton, buyTokenWithMana, cancelOffer, idleToken, itemUrl, listToken, makeOffer, ownerAction, removeListing, resales, text, tokenUrl, turnOffPermissions, type ItemRow, type ResaleRow, type Token } from "./shop.mts";
import { fakeRelay } from "./stage.mts";
import { showStaged, stagedTrade, type Staged } from "./staged.mts";
import { accepts, cancels, either, letsSell, letsSpendMana, MARKETPLACE, signs, stopsMana, STORE, transfers } from "./stops.mts";

const STAGED_LISTING = "Staged: the listing. A real one costs gas to take down, so its owner's key signs one that only this run's windows are shown.";
const STAGED_OFFER = "Staged: the offer. A real one costs gas to cancel, so its maker's key signs one that only this run's windows are shown.";
const STAGED_RELAY = "Staged: the relay's answer. The site's own relay is never asked.";
const people = (c: Context) => [c.a, c.b].filter((x) => x?.page);

/** A token of the harness's collection that `x` holds and isn't on sale. */
const holds = (c: Context, x: Person, got: (t: Token) => void): Step => ({
  name: `${x.name} holds a token that isn't on sale`, part: "given",
  actor: "Chain",
  async run() {
    const token = await idleToken(c.sites, lower(c.item.contract), x.address);
    if (!token) throw new Error(`${x.name} holds none`);
    const owner = await c.amoy.readContract({ address: token.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(token.tokenId)] });
    if (lower(owner) !== lower(x.address)) throw new Error(`the Shop says that ${x.name} holds token ${issued(token)}, and the chain says someone else does`);
    got(token);
    return `Token ${issued(token)}`;
  },
});
type OnSale = { token: Token; trade: Staged; off: () => Promise<void> };
/** `x` has it on sale, as every window of the run sees. */
const onSale = (c: Context, x: Person, token: () => Token, price: string, got: (s: OnSale) => void = () => {}, name = `${x.name} has it on sale for ${price} MANA`): Step => ({
  name, part: "given",
  actor: "Staged",
  async run() {
    const trade = await stagedTrade(c, "listing", x, token(), price);
    const offs = await Promise.all(people(c).map((p) => showStaged(p.page, trade)));
    got({ token: token(), trade, off: async () => void (await Promise.all(offs.map((off) => off()))) });
    return "Only this run's windows see it";
  },
});
/** `x` has an open offer on someone else's token, as every window of the run sees. */
const offered = (c: Context, x: Person, owner: Person, token: () => Token, price: string, { ended = false, got = () => {} }: { ended?: boolean; got?: (s: Staged) => void } = {}): Step => ({
  name: `${x.name} has ${ended ? "an offer that ended" : "an open offer"} of ${price} MANA on it`, part: "given",
  actor: "Staged",
  async run() {
    const trade = await stagedTrade(c, "offer", x, token(), price, { owner: owner.address, ended });
    await Promise.all(people(c).map((p) => showStaged(p.page, trade)));
    got(trade);
    return "Only this run's windows see it";
  },
});
const sellPermission = (c: Context, x: Person, on: boolean): Step => ({
  name: `${x.name} ${on ? "already lets" : "has never let"} the marketplace sell its items of the collection`, part: "given",
  actor: "Chain",
  async run() {
    const is = await c.amoy.readContract({ address: c.item.contract as Hex, abi: erc721Abi, functionName: "isApprovedForAll", args: [x.address, MARKETPLACE as Hex] });
    if (is !== on) throw new Error(`the permission is ${is ? "on" : "off"}`);
    return on ? "The permission is on" : "The permission is off";
  },
});
const allowsMarketplace = (c: Context, x: Person, on: boolean) => manaPermission(c, x, MARKETPLACE, "the marketplace", on);

const [buys, sells, offers] = ["buys it", "sells it", "makes the offer"];

/** The resale's button: signed out, it asks to sign in first. */
const buyIt = (x: Person) => x.page.getByRole("button", { name: /^Buy with MANA$/i }).first();
const RESALE = variants("UC-11", "Buy another account's item", (() => {
  const first = (c: Context, gasless = false): Step[] => {
    let token!: Token;
    return [
      holds(c, c.b, (t) => (token = t)),
      onSale(c, c.b, () => token, c.price),
      allowsMarketplace(c, c.a, false),
      {
        name: "A buys it from its page, and is asked for a permission first", part: "when",
        actor: "A",
        stops: letsSpendMana(MARKETPLACE, c.price),
        run: (s) => buyTokenWithMana(c.a.page, c.sites, token, c.price, s),
      },
      ...(gasless ? [{
        name: "A's wallet paid no gas", part: "then" as const,
        actor: "A",
        async run() {
          if (c.a.wallet.sent.length) throw new Error(`A's wallet sent ${c.a.wallet.sent.length} transactions of its own`);
        },
      }] : []),
    ];
  };
  return [
    { v: "a", title: "first time, so the Shop asks for a permission", roles: { a: buys }, note: STAGED_LISTING, steps: (c: Context) => first(c) },
    {
      v: "b", title: "already authorized", roles: { b: buys }, note: STAGED_LISTING,
      steps(c: Context) {
        let token!: Token;
        const bar = topBar(c, c.b);
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          allowsMarketplace(c, c.b, true),
          {
            name: "B buys it from its page, with no permission asked", part: "when",
            actor: "B",
            stops: (asked) => accepts("listing", [{ asset: token, price: c.price }], false)(asked),
            async run(s) {
              await bar.during(() => buyTokenWithMana(c.b.page, c.sites, token, c.price, s));
              if (s.permissions()) throw new Error(`the Shop asked for ${s.permissions()} permissions, not none`);
            },
          },
          bar.step,
        ];
      },
    },
    {
      v: "c", title: "not enough MANA", roles: { a: buys },
      steps(c: Context) {
        let row!: ResaleRow;
        return [
          {
            name: "A resale costs more MANA than A holds", part: "given",
            actor: "Chain",
            async run() {
              const { mana } = await fundsOf(c.amoy, c.a.address);
              const found = (await resales(c.sites)).find((r) => r.order && BigInt(r.order.price) > mana);
              if (!found) throw new Error("the site has no resale today that A can't afford");
              row = found;
              return `“${row.nft.name}” costs ${formatEther(BigInt(row.order!.price))} MANA, and A holds ${Number(formatEther(mana)).toFixed(3)}`;
            },
          },
          {
            name: "A opens the purchase, and Buy is off", part: "then",
            actor: "A",
            async run(s) {
              const { page } = c.a;
              await page.goto(tokenUrl(c.sites, { contract: row.nft.contractAddress, tokenId: row.nft.tokenId }));
              await buyButton(page).waitFor({ timeout: PAGE_MS });
              await s.shot("the token on sale, on its page");
              if (!(await buyButton(page).isEnabled())) return "The page's own button is off";
              await buyButton(page).click();
              await appears(page, s, page.getByTestId("buy-modal"));
              await page.waitForTimeout(3000);
              await s.shot("the purchase");
              if (await page.locator('[data-testid="buy-modal-buy"]:not([disabled])').count()) throw new Error("Buy can be pressed");
              return mustSay((await page.getByTestId("buy-modal").innerText()).replace(/\s+/g, " "), /MANA/);
            },
          },
        ];
      },
    },
    {
      v: "d", title: "signed out", roles: { a: buys }, signedOut: ["a" as const],
      steps(c: Context) {
        let row!: ResaleRow;
        return [
          {
            name: "A sees a resale and its price without signing in", part: "given",
            actor: "A",
            async run() {
              [row] = (await resales(c.sites)) as [ResaleRow];
              if (!row) throw new Error("the site has no resale today");
              await c.a.page.goto(tokenUrl(c.sites, { contract: row.nft.contractAddress, tokenId: row.nft.tokenId }));
              await buyIt(c.a).waitFor({ timeout: PAGE_MS });
              const price = (await c.a.page.locator("main").innerText()).match(/price\s+([\d.,]+)/i)?.[1];
              if (!price) throw new Error("the page shows no price");
              return `“${row.nft.name}”: ${price} MANA`;
            },
          },
          {
            name: "A presses Buy, and signs in", part: "when",
            actor: "A",
            async run(s) {
              await buyIt(c.a).click();
              await passLogin(c.a, s);
            },
          },
          {
            name: "A is back on the token, and can go on", part: "then",
            actor: "A",
            async run() {
              await c.a.page.waitForURL((url) => url.pathname.includes(`/token/${row.nft.contractAddress}/${row.nft.tokenId}`), { timeout: PAGE_MS });
              await buyIt(c.a).or(c.a.page.getByTestId("buy-modal")).first().waitFor({ timeout: PAGE_MS });
              await c.a.page.waitForTimeout(3000);
              return (await c.a.page.getByTestId("buy-modal").isVisible()) ? "The purchase opens by itself" : "The purchase waits for another press on Buy";
            },
          },
        ];
      },
    },
    { v: "e", title: "right after giving the permission, only the relay pays the gas", roles: { a: buys }, note: STAGED_LISTING, steps: (c: Context) => first(c, true) },
    {
      v: "f", title: "the relay refuses, so the wallet sends it and pays the gas", roles: { b: buys }, note: `${STAGED_LISTING} ${STAGED_RELAY}`,
      steps(c: Context) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          allowsMarketplace(c, c.b, true),
          {
            name: "B buys it, and the relay refuses to send it", part: "when",
            actor: "B",
            stops: (asked) => accepts("listing", [{ asset: token, price: c.price }], true)(asked),
            async run(s) {
              await fakeRelay(c.b, "refuses");
              await buyTokenWithMana(c.b.page, c.sites, token, c.price, s);
            },
          },
        ];
      },
    },
    byEmail("g", "an email account that holds MANA", INBOX, ["A signs in with the code from the email", "A buys it with no wallet window and no gas", "A owns it on chain"]),
    byEmail("h", "an email account with no MANA", INBOX, ["A signs in with the code from the email", "The page says “Not for Sale”, with no way to make an offer"]),
  ];
})());

const DEAD = variants("UC-12", "A token that can't be bought", [
  {
    v: "a", title: "A's own listing", roles: { a: "looks at its listing" }, note: STAGED_LISTING,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        onSale(c, c.a, () => token, c.price),
        {
          name: "A's page offers to edit the price or take it down, and not to buy it", part: "then",
          actor: "A",
          async run() {
            await c.a.page.goto(tokenUrl(c.sites, token));
            await c.a.page.getByTestId("owner-edit-price").waitFor({ timeout: PAGE_MS });
            await c.a.page.getByTestId("owner-remove").waitFor({ timeout: 5000 });
            if (await buyButton(c.a.page).isVisible()) throw new Error("A is offered to buy its own token");
            if (await c.a.page.getByTestId("owner-transfer").isVisible()) throw new Error("A can transfer it while it is on sale");
            return `At ${await text(c.a.page, "owner-price")}`;
          },
        },
      ];
    },
  },
  {
    v: "b", title: "not on sale", roles: { b: "looks at A's token" },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "The page says “Not for Sale”, and offers to make an offer", part: "then",
          actor: "B",
          async run() {
            await c.b.page.goto(tokenUrl(c.sites, token));
            await notForSale(c.b);
            await c.b.page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
            return mustSay(await text(c.b.page, "detail-not-for-sale"), /not for sale/i);
          },
        },
      ];
    },
  },
  ...(["c", "d"] as const).map((v) => ({
    v, title: v === "c" ? "A takes it down while B has the purchase open" : "A changes the price while B has the purchase open", roles: { b: "has the purchase open" }, note: STAGED_LISTING,
    steps(c: Context): Step[] {
      let token!: Token;
      let sale!: OnSale;
      const buy = () => c.b.page.locator('[data-testid="buy-modal-buy"]:not([disabled])');
      return [
        holds(c, c.a, (t) => (token = t)),
        onSale(c, c.a, () => token, c.price, (s) => (sale = s)),
        {
          name: "B opens the purchase", part: "given",
          actor: "B",
          async run(s) {
            await c.b.page.goto(tokenUrl(c.sites, token));
            await buyButton(c.b.page).waitFor({ timeout: PAGE_MS });
            await buyButton(c.b.page).click();
            await appears(c.b.page, s, buy());
          },
        },
        {
          name: v === "c" ? "A takes it down" : "A changes its price", part: "when",
          actor: "Staged",
          async run() {
            await sale.off();
            if (v === "c") return "B's window is told that it isn't on sale";
            const trade = await stagedTrade(c, "listing", c.a, token, String(Number(c.price) * 1.5));
            await showStaged(c.b.page, trade);
            return `It now costs ${Number(c.price) * 1.5} MANA, in a new listing`;
          },
        },
        {
          name: "B presses Buy, and isn't asked to pay for it", part: "then",
          actor: "B",
          async run(s) {
            const asked = c.b.wallet.asked.length;
            await buy().click();
            const words = await Promise.race([
              errorSaid(c.b, s),
              c.b.page.getByTestId("price-changed").first().waitFor({ timeout: PAGE_MS }).then(() => text(c.b.page, "price-changed")),
            ]);
            if (c.b.wallet.asked.length !== asked) throw new Error("the wallet was asked to pay for the old listing");
            return mustSay(words, /no longer available|isn't (on|for) sale|changed|gone/i);
          },
        },
      ];
    },
  })),
  waits("e", "the listing expired", TWO_DAYS, "A put it on sale until yesterday", "B opens its page", "It can't be bought", { b: "looks at A's token" }),
  waits("f", "A transferred it after putting it on sale", GAS, "A put it on sale, and then transferred it", "B opens its page", "It can't be bought", { b: "looks at the token" }),
]);

/** `x`'s dialog for a token's sale, open from its page. */
const openSale = async (c: Context, x: Person, token: Token, s: Parameters<Step["run"]>[0]) => {
  await ownerAction(x.page, c.sites, token, "owner-resell", s);
  await appears(x.page, s, x.page.getByTestId("shop-sell").getByLabel("Price"));
};
const SELL = variants("UC-13", "Put an item up for sale", [
  {
    v: "a", title: "first time in a collection, so the Shop asks for a permission", roles: { b: sells },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.b, (t) => (token = t)),
        sellPermission(c, c.b, false),
        {
          name: "B puts it up for sale, and is asked for a permission first", part: "when",
          actor: "B",
          stops: letsSell(c.item.contract),
          async run(s) {
            await ownerAction(c.b.page, c.sites, token, "owner-resell", s);
            await listToken(c.b.page, c.price, s);
          },
        },
      ];
    },
  },
  {
    v: "b", title: "already authorized", roles: { a: sells },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        sellPermission(c, c.a, true),
        {
          name: "A puts it up for sale with one signature", part: "when",
          actor: "A",
          stops: (asked) => signs("listing", token, c.price)(asked),
          async run(s) {
            await ownerAction(c.a.page, c.sites, token, "owner-resell", s);
            await listToken(c.a.page, c.price, s);
          },
        },
      ];
    },
  },
  {
    v: "c", title: "a price that can't be used", roles: { a: sells },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "Each wrong price is refused, and A can't go on", part: "then",
          actor: "A",
          async run(s) {
            await openSale(c, c.a, token, s);
            const dialog = c.a.page.getByTestId("shop-sell");
            const go = dialog.getByRole("button", { name: /^Continue$/ });
            if (await go.isEnabled()) throw new Error("A can go on with no price");
            await s.shot("no price");
            const told: string[] = [];
            for (const [typed, what] of [["0", "zero"], ["1.1234567890123456789", "too many decimals"], ["1,5", "a comma"], ["abc", "letters"]] as const) {
              await dialog.getByLabel("Price").fill(typed);
              await c.a.page.waitForTimeout(400);
              await s.shot(`a price of “${typed}”`);
              if (await go.isEnabled()) throw new Error(`A can go on with ${what}: “${typed}”`);
              const id = await dialog.getByLabel("Price").getAttribute("aria-describedby");
              const words = id ? (await dialog.locator(id.split(" ").map((i) => `[id="${i}"]`).join(",")).allInnerTexts()).join(" ").trim() : "";
              told.push(`${what}: ${words ? `“${words}”` : "no reason given"}`);
              if (!words) s.note(`With ${what}, the form gives no reason`);
            }
            return told.join("; ");
          },
        },
      ];
    },
  },
  {
    v: "d", title: "A rejects the signature", roles: { a: sells },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        sellPermission(c, c.a, true),
        {
          name: "A goes on to the signature, and rejects it", part: "when",
          actor: "A",
          async run(s) {
            await ownerAction(c.a.page, c.sites, token, "owner-resell", s);
            c.a.wallet.refuses = true;
            const said = await listToken(c.a.page, c.price, s).then(() => null, (e: Error) => e.message);
            const words = said ?? "";
            if (!words) throw new Error("the Shop says that it is on sale");
            return mustSay(words, /cancelled|declined|rejected/i);
          },
        },
        {
          name: "Nothing is on sale", part: "then",
          actor: "A",
          async run() {
            await c.a.page.goto(tokenUrl(c.sites, token));
            await c.a.page.getByTestId("owner-resell").waitFor({ timeout: PAGE_MS });
          },
        },
      ];
    },
  },
  {
    v: "e", title: "there is an open offer on it", roles: { a: sells }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "A puts it up for sale all the same", part: "then",
          actor: "A",
          stops: (asked) => either(letsSell(c.item.contract), signs("listing", token, c.price))(asked),
          async run(s) {
            await openSale(c, c.a, token, s);
            const words = (await c.a.page.getByTestId("shop-sell").innerText()).replace(/\s+/g, " ");
            s.note(/offer|bid/i.test(words) ? `The dialog speaks of the offer: “${words}”` : "The dialog doesn't mention the offer");
            await listToken(c.a.page, c.price, s);
          },
        },
      ];
    },
  },
  byEmail("f", "an email account", INBOX, ["A signs in with the code from the email", "A puts it up for sale with no wallet window and no gas", "It is on sale at that price"], sells),
]);

const NEW_PRICE = "1.5";
const EDIT = [
  ...variants("UC-14", "Change the price", [
    {
      v: "a", title: "a wallet account", roles: { a: sells }, note: STAGED_LISTING,
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          {
            name: "A sets another price, and takes the old listing down first", part: "when",
            actor: "A",
            stops: (asked) => cancels(token)(asked),
            async run(s) {
              await ownerAction(c.a.page, c.sites, token, "owner-edit-price", s);
              await listToken(c.a.page, NEW_PRICE, s);
            },
          },
        ];
      },
    },
    {
      v: "b", title: "the relay is down, so the wallet pays", roles: { a: sells }, note: `${STAGED_LISTING} ${STAGED_RELAY}`,
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          {
            name: "A sets another price, the relay refuses, and A chooses to pay the fee", part: "when",
            actor: "A",
            stops: (asked) => cancels(token, true)(asked),
            async run(s) {
              await fakeRelay(c.a, "refuses");
              await ownerAction(c.a.page, c.sites, token, "owner-edit-price", s);
              await listToken(c.a.page, NEW_PRICE, s).catch(() => {});
              await paysTheFee(c.a, s, "shop-sell-pays", /^Pay the fee and go on$/);
            },
          },
        ];
      },
    },
    byEmail("c", "an email account", INBOX, ["A signs in with the code from the email", "A sets another price", "Only the new price can be bought"], sells),
  ]),
  ...variants("UC-15", "Take it down", [
    {
      v: "a", title: "a wallet account", roles: { a: sells }, note: STAGED_LISTING,
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          {
            name: "A takes it down", part: "when",
            actor: "A",
            stops: (asked) => cancels(token)(asked),
            async run(s) {
              await ownerAction(c.a.page, c.sites, token, "owner-remove", s);
              await removeListing(c.a.page, s);
            },
          },
        ];
      },
    },
    {
      v: "b", title: "the relay is down, so the wallet pays", roles: { a: sells }, note: `${STAGED_LISTING} ${STAGED_RELAY}`,
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          onSale(c, c.a, () => token, c.price),
          {
            name: "A takes it down, the relay refuses, and A chooses to pay the fee", part: "when",
            actor: "A",
            stops: (asked) => cancels(token, true)(asked),
            async run(s) {
              await fakeRelay(c.a, "refuses");
              await ownerAction(c.a.page, c.sites, token, "owner-remove", s);
              await removeListing(c.a.page, s).catch(() => {});
              await paysTheFee(c.a, s, "shop-gasless-failed", /^Pay the fee and remove$/);
            },
          },
        ];
      },
    },
    byEmail("c", "an email account", INBOX, ["A signs in with the code from the email", "A takes it down with no gas", "It can't be bought any more"], sells),
  ]),
];
/** The dialog that says the relay can't send it: A goes on, and its own wallet pays. */
async function paysTheFee(x: Person, s: Parameters<Step["run"]>[0], testId: string, name: RegExp): Promise<void> {
  const pay = x.page.getByRole("button", { name });
  await appears(x.page, s, x.page.getByTestId(testId).and(x.page.locator(":visible")).or(pay).first());
  await s.shot("the relay can't send it, and the wallet can");
  await pay.click();
  await s.wait("the wallet to be asked", async () => (x.wallet.sent.length ? true : undefined), PAGE_MS);
}

const OFFER = variants("UC-16", "Make an offer", [
  {
    v: "a", title: "first time, so the Shop asks for a permission", roles: { a: offers },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.b, (t) => (token = t)),
        allowsMarketplace(c, c.a, false),
        {
          name: "A makes an offer on it, and is asked for a permission first", part: "when",
          actor: "A",
          stops: letsSpendMana(MARKETPLACE, c.price),
          run: (s) => makeOffer(c.a.page, c.sites, token, c.price, s),
        },
      ];
    },
  },
  {
    v: "b", title: "already authorized", roles: { b: offers },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        allowsMarketplace(c, c.b, true),
        {
          name: "B makes an offer on it with one signature", part: "when",
          actor: "B",
          stops: (asked) => signs("offer", token, c.price)(asked),
          run: (s) => makeOffer(c.b.page, c.sites, token, c.price, s),
        },
      ];
    },
  },
  {
    v: "c", title: "on an item, for any copy of it", roles: { b: offers },
    note: `Goes up to the signature. What comes after needs ${CREATOR}.`,
    steps(c) {
      let row!: ItemRow;
      return [
        {
          name: "B opens an item that isn't on sale, and makes an offer", part: "when",
          actor: "B",
          stops: (asked) => either(signs("offer", { contract: lower(row.contractAddress), itemId: row.itemId }, c.price), letsSpendMana(MARKETPLACE, c.price))(asked),
          async run(s) {
            const { page } = c.b;
            row = await pick(c.sites, "item that isn't on sale", "isOnSale=false&first=200", (r) => r.available > 0);
            await page.goto(itemUrl(c.sites, { contract: lower(row.contractAddress), itemId: row.itemId }));
            await page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
            await s.shot("the item's page");
            await page.getByTestId("cta-make-offer").click();
            const dialog = page.getByRole("dialog");
            await appears(page, s, dialog.getByLabel("Offer amount"));
            await dialog.getByLabel("Offer amount").fill(c.price);
            await dialog.getByRole("button", { name: /^Send offer$/, disabled: false }).waitFor({ timeout: PAGE_MS });
            await s.shot("the offer, before sending it");
            await dialog.getByRole("button", { name: /^Send offer$/ }).click();
            const next = dialog.getByRole("button", { name: /^(Authorize|Sign offer)$/, disabled: false });
            await appears(page, s, next);
            await s.shot("the offer's next step");
            await next.click();
            await s.wait("the offer to be sent", async () => ((await page.getByRole("dialog", { name: "Offer sent!" }).isVisible()) ? true : undefined), PAGE_MS);
          },
        },
      ];
    },
  },
  {
    v: "d", title: "a second offer on the same token", roles: { b: offers }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "B opens Make offer again", part: "when",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
            await s.shot("the token's page, with an offer of B's");
            await page.getByTestId("cta-make-offer").click();
            await appears(page, s, page.getByRole("dialog").getByLabel("Offer amount"));
            await page.getByRole("dialog").getByLabel("Offer amount").fill("0.5");
            const told = page.getByRole("dialog").getByText(/already have/i).first();
            await told.waitFor({ timeout: PAGE_MS });
            return mustSay((await told.innerText()).replace(/\s+/g, " "), /already have a bid/i);
          },
        },
        {
          name: "B sends it", part: "then",
          actor: "B",
          stops: (asked) => either(signs("offer", token, "0.5"), letsSpendMana(MARKETPLACE, "0.5"))(asked),
          async run(s) {
            const dialog = c.b.page.getByRole("dialog");
            await s.shot("the second offer, before sending it");
            await dialog.getByRole("button", { name: /^Send offer$/ }).click();
            const next = dialog.getByRole("button", { name: /^(Authorize|Sign offer)$/, disabled: false });
            await appears(c.b.page, s, next);
            await next.click();
            await s.wait("the offer to be sent", async () => ((await c.b.page.getByRole("dialog", { name: "Offer sent!" }).isVisible()) ? true : undefined), PAGE_MS);
          },
        },
      ];
    },
  },
  {
    v: "e", title: "more than B's MANA", roles: { b: offers },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "B offers more than it holds, and can't send it", part: "then",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("cta-make-offer").click({ timeout: PAGE_MS });
            const dialog = page.getByRole("dialog");
            await appears(page, s, dialog.getByLabel("Offer amount"));
            await dialog.getByLabel("Offer amount").fill("5000");
            const short = dialog.getByText("You don't have enough MANA.");
            await appears(page, s, short);
            if (await dialog.getByRole("button", { name: /^Send offer$/ }).isEnabled()) throw new Error("it can be sent");
            return mustSay(await short.first().innerText(), /enough MANA/);
          },
        },
      ];
    },
  },
  {
    v: "f", title: "on B's own token", roles: { b: "tries it on its own token" },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.b, (t) => (token = t)),
        {
          name: "Its page has no button for it, and the direct link says why", part: "then",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("owner-resell").waitFor({ timeout: PAGE_MS });
            if (await page.getByTestId("cta-make-offer").isVisible()) throw new Error("B can make an offer on its own token");
            await s.shot("B's own token, with no way to make an offer");
            await page.goto(`${tokenUrl(c.sites, token)}/bid`);
            const why = page.getByText(/can't make an offer on it/);
            await why.first().waitFor({ timeout: PAGE_MS });
            return mustSay((await why.first().innerText()).replace(/\s+/g, " "), /You own/);
          },
        },
      ];
    },
  },
  {
    v: "g", title: "signed out", roles: { b: offers }, signedOut: ["b"],
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "B presses Make offer, and signs in", part: "when",
          actor: "B",
          async run(s) {
            await c.b.page.goto(tokenUrl(c.sites, token));
            await c.b.page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
            await s.shot("the token's page, signed out");
            await c.b.page.getByTestId("cta-make-offer").click();
            const signIn = c.b.page.getByRole("dialog").getByRole("button", { name: /sign in/i }).or(c.b.page.getByRole("dialog").getByRole("link", { name: /sign in/i }));
            await c.b.page.waitForURL(/\/auth\/login/, { timeout: 15_000 }).catch(async () => {
              await s.shot("what it says before signing in");
              await signIn.first().click();
            });
            await passLogin(c.b, s);
          },
        },
        {
          name: "B is back on the token, and can make the offer", part: "then",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            await page.waitForURL((url) => url.pathname.includes(`/token/${token.contract}/${token.tokenId}`), { timeout: PAGE_MS });
            const amount = page.getByRole("dialog").getByLabel("Offer amount");
            await page.getByTestId("cta-make-offer").or(amount).first().waitFor({ timeout: PAGE_MS });
            await page.waitForTimeout(3000);
            if (await amount.isVisible()) return "The offer opens by itself";
            await s.shot("the token's page, signed in");
            await page.getByTestId("cta-make-offer").click();
            await appears(page, s, amount);
            return "The offer waits for another press on Make offer";
          },
        },
      ];
    },
  },
  byEmail("h", "an email account that holds MANA", INBOX, ["A signs in with the code from the email", "A makes an offer with no wallet window and no gas", "It is among A's offers"], offers),
]);

const CANCEL = variants("UC-17", "Cancel an offer", [
  {
    v: "a", title: "a wallet account", roles: { b: "cancels its offer" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price),
        { name: "B cancels it from My items", part: "when", actor: "B", stops: (asked) => cancels(token)(asked), run: (s) => cancelOffer(c.b.page, c.sites, token, s) },
      ];
    },
  },
  {
    v: "b", title: "the relay is down, so the wallet pays", roles: { b: "cancels its offer" }, note: `${STAGED_OFFER} ${STAGED_RELAY}`,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "B cancels it, the relay refuses, and B chooses to pay the fee", part: "when",
          actor: "B",
          stops: (asked) => cancels(token, true)(asked),
          async run(s) {
            await fakeRelay(c.b, "refuses");
            await cancelOffer(c.b.page, c.sites, token, s).catch(() => {});
            await paysTheFee(c.b, s, "shop-cancel-offer-pays", /^Pay the fee and cancel$/);
          },
        },
      ];
    },
  },
  byEmail("c", "an email account", INBOX, ["A signs in with the code from the email", "A cancels its offer with no gas", "The owner can't accept it any more"], "cancels its offer"),
]);

const ACCEPT = variants("UC-18", "Accept an offer", [
  {
    v: "a", title: "a wallet account, which pays the gas", roles: { a: "accepts the offer" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        sellPermission(c, c.a, true),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "A reviews it, types its amount and accepts it", part: "when",
          actor: "A",
          stops: (asked) => accepts("offer", [{ asset: token, price: c.price }], true)(asked),
          run: (s) => acceptOffer(c.a.page, c.sites, token, c.price, s),
        },
      ];
    },
  },
  waits("b", "first time in that collection", "a pass that spends gas: A has already let the marketplace sell this collection, and B can't get offers that A can pay", "A has never let the marketplace sell this collection, and there is an offer on its token", "A accepts it", "The Shop asks for the permission first, and then to accept it", { a: "accepts the offer" }),
  byEmail("c", "an email account", INBOX, ["A signs in with the code from the email", "A accepts an offer with no gas", "The one who made it owns the token"], "accepts the offer"),
]);

/** Opens the review of the only offer on `x`'s token, from the token's offers. */
const openReview = async (c: Context, x: Person, token: Token, s: Parameters<Step["run"]>[0]) => {
  await x.page.goto(`${tokenUrl(c.sites, token)}/bids`);
  const accept = x.page.getByRole("button", { name: /^Accept$/ }).first();
  await accept.waitFor({ timeout: PAGE_MS });
  await accept.scrollIntoViewIfNeeded();
  await s.shot("the token's offers");
  await accept.click();
  await x.page.getByTestId("shop-accept").or(x.page.getByTestId("shop-accept-confirm")).first().waitFor({ timeout: PAGE_MS });
};
const reviewSays = async (x: Person) => (await x.page.getByRole("dialog").first().innerText()).replace(/\s+/g, " ");
/** Types the amount, presses Accept offer and then Authorize, each when it can, and returns the dialog's words once it has settled. */
const triesToAccept = async (x: Person, price: string, s: Parameters<Step["run"]>[0]) => {
  const confirm = x.page.getByTestId("shop-accept-confirm");
  const amount = confirm.getByLabel("Enter the offer amount to confirm");
  if (await amount.isVisible()) {
    await amount.fill(price);
    const accept = confirm.getByRole("button", { name: /^Accept offer$/, disabled: false });
    await accept.waitFor({ timeout: PAGE_MS });
    await s.shot("the offer, before accepting it");
    await accept.click();
    const authorize = x.page.getByRole("dialog").getByRole("button", { name: /^Authorize$/, disabled: false });
    if (await authorize.waitFor({ timeout: 8000 }).then(() => true, () => false)) {
      await s.shot("the permission, before giving it");
      await authorize.click();
      await x.page.waitForTimeout(6000);
    }
    await s.shot("what the Shop says");
  }
  return reviewSays(x);
};
const REFUSED = variants("UC-19", "An offer that can't be accepted", [
  {
    v: "a", title: "the token is on sale", roles: { a: "tries to accept it" }, note: `${STAGED_OFFER} The listing is staged too.`,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        onSale(c, c.a, () => token, "2"),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "A tries to accept it, and is told to take the listing down first", part: "then",
          actor: "A",
          async run(s) {
            await openReview(c, c.a, token, s);
            const told = c.a.page.getByText(/Remove the listing to accept this offer/);
            await appears(c.a.page, s, told.first());
            return mustSay((await told.first().innerText()).replace(/\s+/g, " "), /on sale/);
          },
        },
      ];
    },
  },
  {
    v: "b", title: "B no longer has the MANA", roles: { a: "tries to accept it" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        allowsMarketplace(c, c.b, true),
        {
          name: "B holds less than 50 MANA", part: "given",
          actor: "Chain",
          async run() {
            const { mana } = await fundsOf(c.amoy, c.b.address);
            if (mana >= parseEther("50")) throw new Error(`B holds ${formatEther(mana)} MANA`);
            return `B holds ${formatEther(mana)} MANA`;
          },
        },
        offered(c, c.b, c.a, () => token, "50"),
        {
          name: "A tries to accept it, and its wallet isn't asked to pay any gas", part: "then",
          actor: "A",
          async run(s) {
            await openReview(c, c.a, token, s);
            return mustSay(await triesToAccept(c.a, "50", s), /can't pay|enough MANA/i);
          },
        },
      ];
    },
  },
  {
    v: "c", title: "the one who made it turned the permission off", roles: { b: "tries to accept it" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.b, (t) => (token = t)),
        allowsMarketplace(c, c.a, false),
        offered(c, c.a, c.b, () => token, c.price),
        {
          name: "B tries to accept it, and its wallet isn't asked to pay any gas", part: "then",
          actor: "B",
          async run(s) {
            await openReview(c, c.b, token, s);
            return mustSay(await triesToAccept(c.b, c.price, s), /can't pay|enough MANA/i);
          },
        },
      ];
    },
  },
  {
    v: "d", title: "the offer ended", roles: { a: "tries to accept it" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      let offer!: Staged;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price, { ended: true, got: (o) => (offer = o) }),
        {
          name: "A opens the token's offers, and can't accept it", part: "then",
          actor: "A",
          async run(s) {
            await c.a.page.goto(`${tokenUrl(c.sites, token)}/bids`);
            await c.a.page.getByRole("heading", { level: 1 }).first().waitFor({ timeout: PAGE_MS });
            await s.wait("the page to read the offer", async () => (offer.shown ? true : undefined), PAGE_MS);
            await c.a.page.waitForTimeout(3000);
            await c.a.page.evaluate(() => scrollTo(0, document.body.scrollHeight));
            const accept = c.a.page.getByRole("button", { name: /^Accept$/ });
            if ((await accept.count()) && (await accept.first().isEnabled())) throw new Error("A can press Accept");
            return (await c.a.page.getByText(/^Expired$/).count()) ? "It is listed as “Expired”, with no way to accept it" : "It isn't listed";
          },
        },
      ];
    },
  },
  waits("e", "A transferred the token, so the offer passes to its new owner", GAS, "B has an open offer on A's token, and A transferred it", "The new owner opens its offers", "The new owner can accept it, and A can't", { a: "transfers the token" }),
  {
    v: "f", title: "a wrong amount in the confirmation", roles: { a: "tries to accept it" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        offered(c, c.b, c.a, () => token, c.price),
        {
          name: "A types another amount, and can't go on", part: "then",
          actor: "A",
          async run(s) {
            await openReview(c, c.a, token, s);
            const confirm = c.a.page.getByTestId("shop-accept-confirm");
            await confirm.getByLabel("Enter the offer amount to confirm").fill("7");
            await c.a.page.waitForTimeout(1000);
            if (await confirm.getByRole("button", { name: /^Accept offer$/ }).isEnabled()) throw new Error("A can accept it");
          },
        },
      ];
    },
  },
]);

const opensTransfer = async (c: Context, x: Person, token: Token, s: Parameters<Step["run"]>[0]) => {
  await x.page.goto(tokenUrl(c.sites, token));
  await x.page.getByTestId("owner-transfer").waitFor({ timeout: PAGE_MS });
  await s.shot("the token's page, as its owner sees it");
  await x.page.getByTestId("owner-transfer").click();
  const to = x.page.getByTestId("shop-transfer").getByLabel("Recipient address");
  await appears(x.page, s, to);
  await s.shot("the form, as it opens");
  return to;
};
/** Transfers `token` to `address`, up to its confirmation. */
const sends = async (c: Context, x: Person, token: Token, address: string, s: Parameters<Step["run"]>[0]) => {
  await (await opensTransfer(c, x, token, s)).fill(address);
  await s.shot("the address, before Continue");
  await x.page.getByTestId("shop-transfer").getByRole("button", { name: /^Continue$/ }).click();
  const go = x.page.getByTestId("shop-transfer-confirm").getByRole("button", { name: /^Transfer$/, disabled: false });
  await appears(x.page, s, go);
  await s.shot("the transfer, before confirming it");
  await go.click();
};
const TRANSFER = variants("UC-20", "Transfer an item", [
  {
    v: "a", title: "a wallet account", roles: { a: "sends it to B" },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "A transfers it to B's address", part: "when",
          actor: "A",
          stops: (asked) => transfers(token, c.a.address, c.b.address)(asked),
          async run(s) {
            await sends(c, c.a, token, c.b.address, s);
            await s.wait("the transfer to finish", async () => ((await c.a.page.getByTestId("shop-transfer").getByText("Transfer complete!").isVisible()) ? true : undefined), 4 * PAGE_MS);
          },
        },
      ];
    },
  },
  {
    v: "b", title: "an address that can't be used", roles: { a: "sends it" },
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "Each wrong address is refused with its reason, and A can't go on", part: "then",
          actor: "A",
          async run(s) {
            const to = await opensTransfer(c, c.a, token, s);
            const dialog = c.a.page.getByTestId("shop-transfer");
            const go = dialog.getByRole("button", { name: /^Continue$/ });
            if (await go.isEnabled()) throw new Error("A can go on with no address");
            // One letter in the other case: the address's own check fails.
            const at = [...c.b.address].findIndex((l, i) => i > 1 && /[a-f]/i.test(l));
            const letter = c.b.address[at]!;
            const mistyped = c.b.address.slice(0, at) + (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + c.b.address.slice(at + 1);
            const told: string[] = [];
            for (const [typed, what, why] of [["hello", "not an address", /not a valid address/], [mistyped, "a mistyped one", /looks mistyped/], [c.a.address, "A's own", /your own address/], [`0x${"0".repeat(40)}`, "the empty address", /can't receive items/]] as const) {
              await to.fill(typed);
              await c.a.page.waitForTimeout(400);
              await s.shot(`an address: ${what}`);
              const error = dialog.getByText(why);
              if (!(await error.first().isVisible())) throw new Error(`with ${what}, the Shop doesn't say why`);
              if (await go.isEnabled()) throw new Error(`A can go on with ${what}`);
              told.push(`${what}: “${(await error.first().innerText()).trim()}”`);
            }
            return told.join("; ");
          },
        },
      ];
    },
  },
  {
    v: "c", title: "the token is on sale", roles: { a: "sends it" }, note: STAGED_LISTING,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        onSale(c, c.a, () => token, c.price),
        {
          name: "A opens the transfer by its link, and is told to take the listing down first", part: "then",
          actor: "A",
          async run() {
            await c.a.page.goto(`${tokenUrl(c.sites, token)}/transfer`);
            const told = c.a.page.getByTestId("shop-transfer-blocked");
            await told.waitFor({ timeout: PAGE_MS });
            return mustSay((await told.innerText()).replace(/\s+/g, " "), /Remove the listing to transfer it/);
          },
        },
      ];
    },
  },
  {
    v: "d", title: "the relay is down, so the wallet pays", roles: { a: "sends it to B" }, note: STAGED_RELAY,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "A transfers it, the relay refuses, and A chooses to pay the fee", part: "when",
          actor: "A",
          stops: (asked) => transfers(token, c.a.address, c.b.address, true)(asked),
          async run(s) {
            await fakeRelay(c.a, "refuses");
            await sends(c, c.a, token, c.b.address, s);
            await paysTheFee(c.a, s, "shop-transfer-pays", /^Pay the fee and transfer$/);
          },
        },
      ];
    },
  },
  byEmail("e", "an email account", INBOX, ["A signs in with the code from the email", "A transfers it with no wallet window and no gas", "The other account owns it"], "sends it"),
]);

/** What Settings says to an account with no permission on, whether or not it could check them all. */
const NOTHING_ON = /Nothing is on for your MANA|We couldn't check all your permissions/;
/** The permissions the Settings page lists, once it has read them all. */
const listed = async (c: Context, x: Person, count: number) => {
  await x.page.goto(`${c.sites}/shop/settings`);
  const rows = x.page.getByTestId("authorization");
  await (count ? rows.nth(count - 1) : x.page.getByText(NOTHING_ON).first()).waitFor({ timeout: PAGE_MS });
  await x.page.waitForTimeout(3000);
  return rows;
};
const offs = (c: Context) => either(stopsMana(STORE), stopsMana(MARKETPLACE), letsSell(c.item.contract, false));
const SETTINGS = variants("UC-21", "See and turn off permissions", [
  {
    v: "a", title: "a wallet account, on Polygon", roles: { a: "turns them off" },
    steps: (c) => [
      {
        name: "A turns off each permission in Settings", part: "when",
        actor: "A",
        stops: (asked) => offs(c)(asked),
        async run(s) {
          const { off } = await turnOffPermissions(c.a.page, c.sites, (await givenBy(c, c.a)).length, s);
          return `Turned off ${off.length}`;
        },
      },
    ],
  },
  {
    v: "b", title: "the list shows exactly what is on", roles: { a: "reads its list", b: "reads its list" },
    steps: (c) => [c.a, c.b].map((x) => ({
      name: `${x.name}'s list is what the chain has`, part: "then" as const,
      actor: x.name,
      onFailure: "goes on" as const,
      async run() {
        const on = await permissionsOn(c.amoy, x.address, c.item.contract as Hex);
        const rows = await listed(c, x, on.length);
        const names = (await rows.getByRole("button", { name: /^Turn off / }).evaluateAll((all) => all.map((b) => b.getAttribute("aria-label")!))).map((l) => l.replace("Turn off ", ""));
        if ((await rows.count()) !== on.length) throw new Error(`the page lists ${await rows.count()}, and the chain has ${on.length}: ${names.join("; ")}`);
        // Each row links to its contract, and names MANA or the items.
        const links = await rows.evaluateAll((all) => all.map((row) => [...row.querySelectorAll("a")].map((a) => a.href.toLowerCase()).join(" ")));
        const missing = on.filter((p) => !names.some((name, n) => name.includes("MANA") === p.startsWith("MANA") && links[n]!.includes(p.split(" for ")[1]!.toLowerCase())));
        if (missing.length) throw new Error(`the page doesn't list ${missing.join("; ")}`);
        return `${on.length} in both: ${names.join("; ")}`;
      },
    })),
  },
  waits("c", "the selling permission is off, with a token on sale", "a pass that spends gas: the site itself says whether such a listing can be bought, so a staged one would prove nothing", "B has a token on sale, and turned off the permission to sell that collection", "A opens the purchase", "The Shop says that it can't be bought, before any payment", { a: buys }),
  {
    v: "d", title: "A rejects it in the wallet", roles: { a: "changes its mind" },
    steps: (c) => [
      {
        name: "A presses Turn off, and rejects it in the wallet", part: "when",
        actor: "A",
        async run(s) {
          const on = (await givenBy(c, c.a)).length;
          if (!on) throw new Error("A has no permission on to turn off");
          const rows = await listed(c, c.a, on);
          c.a.wallet.refuses = true;
          await rows.first().getByRole("button", { name: /^Turn off / }).click();
          const told = rows.first().getByRole("alert");
          await appears(c.a.page, s, told);
          return mustSay((await told.innerText()).replace(/\s+/g, " "), /still on/);
        },
      },
    ],
  },
  {
    v: "e", title: "nothing is on", roles: { a: "opens Settings" }, newcomer: true, blocked: "the site's list of sales, which is turned off there: without it Settings can't tell whether it has them all",
    steps: (c) => [
      {
        name: "A new account opens Settings, which lists no permission", part: "when",
        actor: "A",
        async run() {
          await c.a.page.goto(`${c.sites}/shop/settings`);
          const told = c.a.page.getByText(NOTHING_ON);
          await told.first().waitFor({ timeout: PAGE_MS });
          const rows = await c.a.page.getByTestId("authorization").count();
          if (rows) throw new Error(`it lists ${rows}`);
          return `The page says “${(await told.first().innerText()).replace(/\s+/g, " ").replace(/ TRY AGAIN$/i, "")}”`;
        },
      },
      later("The page says that nothing is on", "then", "A"),
    ],
  },
  byEmail("f", "an email account, on Polygon", INBOX, ["A signs in with the code from the email", "A turns one off with no gas", "It is off on chain"], "turns them off"),
  waits("g", "a wallet account, on Ethereum", "test ETH on Sepolia", "A has a permission on Ethereum", "A turns it off, and the wallet pays the fee", "It is off on chain", { a: "turns it off" }),
  byEmail("h", "an email account, on Ethereum", `${INBOX}, and test ETH on Sepolia`, ["A signs in with the code from the email", "The page says that an email account can't turn it off there"], "opens Settings"),
]);

export const TRADES: readonly Scenario[] = [...RESALE, ...DEAD, ...SELL, ...EDIT, ...OFFER, ...CANCEL, ...ACCEPT, ...REFUSED, ...TRANSFER, ...SETTINGS];
