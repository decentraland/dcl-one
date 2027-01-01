// The catalogue's areas about what an account owns: buying a resale, selling, offers, transfers and permissions.
import { transferMessage } from "./polygon-retry.mts";
import { prepare } from "./timing.mts";
import { bidderPage, ownerPage } from "./watch.mts";
import type { Locator } from "playwright-core";
import { erc20Abi, erc721Abi, formatEther, parseEther, type Hex } from "viem";
import { passLogin } from "./actor.mts";
import type { Asked } from "./asked.mts";
import { tryOldPurchase } from "./stale-buy.mts";
import { CREATOR, errorSaid, GAS, later, mustSay, needsGas, pick, seesFunds, STAGED_FUNDS, variants, waits, WHO_PAID, type Variant } from "./case.mts";
import { permissionsOn } from "./chain.mts";
import { givenBack, moveToken, permitOnly, sendMana } from "./direct.mts";
import type { Stops, StepTools } from "./evidence.mts";
import { fundsOf } from "./funding.mts";
import { allowsMarketplace, canBuy, cantBuy, holds, noGas, offered, onSale, listedByOwner, otherThan, sale, sellPermission } from "./given.mts";
import { aboutNow, accepted, CHAIN_MS, givenBy, holdsOffer, INDEXED_MS, listedAt, lower, noOffersLeft, notForSale, notified, offerNotice, ownedAfter, PAGE_MS, topBar, turnOff, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { acceptOffer, appears, buyButton, buyTokenWithMana, cancelOffer, choosesToPayFee, confirmCancelling, finishCancelling, finishListing, finishRemoving, finishSending, itemUrl, listingWarning, listToken, makeOffer, offersOn, ownerAction, removeListing, reviewListing, sendTo, resales, text, tokenRecord, tokenUrl, type ItemRow, type ResaleRow, type Token } from "./shop.mts";
import { fakeRelay, seesAllowance, seesApproval, seesOwner, stage, watchMana } from "./stage.mts";
import { lastOf, listsUntil, onlyOf, previewListing, showStaged, stagedTrade, type Staged } from "./staged.mts";
import { accepts, cancels, either, inAnyOrder, letsSell, letsSpendMana, MARKETPLACE, payment, relayedOffer, signs, stopsMana, STORE, transfers, whenRelayIsDown } from "./stops.mts";

const OLD_LISTINGS = "a listing from before the marketplace of today, and the site has none";
const OLD_OFFERS = "an offer from before the marketplace of today, and the site has none";
export const STAGED_LISTING = "Staged: the listing. A real one costs gas to take down, so its owner's key signs one that only this run's windows are shown.";
export const STAGED_OFFER = "Staged: the offer. A real one costs gas to cancel, so its maker's key signs one that only this run's windows are shown.";
export const STAGED_OWNER = "Staged: who holds the token. The email account has none, so only this run's windows see it hold one of B's.";
const STAGED_RELAY = "Staged: the relay's answer. The site's own relay is never asked.";
/** One that can't be staged, so only a run that sends can do it: `real` are its steps there. */
const onlyForReal = (waiting: Variant, real: (c: Context) => Step[]): Variant => ({ ...waiting, sends: "both", steps: (c) => (c.gas ? real(c) : waiting.steps(c)) });

const [buys, sells, offers] = ["buys it", "sells it", "makes the offer"];

/** The resale's button: signed out, it asks to sign in first. */
const buyIt = (x: Person) => x.page.getByRole("button", { name: /^Buy with MANA$/i }).first();
const RESALE = variants("UC-11", "Buy another account's item", (() => {
  const first = (c: Context, gasless = false): Step[] => {
    let token!: Token;
    const gas = noGas(c.a);
    const pays = (paid: boolean): Stops => (asked) => onlyOf(c.b, token, accepts("listing", [{ asset: token, price: c.price }], paid))(asked);
    return [
      holds(c, c.b, (t) => (token = t)),
      ...onSale(c, c.b, () => token, c.price),
      allowsMarketplace(c, c.a, false),
      ...sale(c, { from: c.b, to: c.a }, () => token, {
        name: "A buys it from its page, and is asked for a permission first", by: c.a,
        stops: letsSpendMana(MARKETPLACE, c.price),
        asks: [letsSpendMana(MARKETPLACE, c.price), ...(gasless ? [pays(false)] : payment(pays))],
        async run(s) {
          gas.from();
          await buyTokenWithMana(c.a.page, c.sites, token, c.price, s);
        },
      }),
      ...(gasless ? [gas.step] : []),
    ];
  };
  return [
    { v: "a", title: "first time, so the Shop asks for a permission", roles: { a: buys }, staged: STAGED_LISTING, sends: "both", steps: (c: Context) => first(c) },
    {
      v: "b", title: "already authorized", roles: { b: buys }, staged: STAGED_LISTING, sends: "both",
      steps(c: Context) {
        let token!: Token;
        const bar = topBar(c, c.b);
        return [
          holds(c, c.a, (t) => (token = t)),
          ...onSale(c, c.a, () => token, c.price),
          allowsMarketplace(c, c.b, true),
          ...sale(c, { from: c.a, to: c.b }, () => token, {
            name: "B buys it from its page, with no permission asked", by: c.b,
            stops: (asked) => onlyOf(c.a, token, accepts("listing", [{ asset: token, price: c.price }], false))(asked),
            async run(s) {
              await bar.during(() => buyTokenWithMana(c.b.page, c.sites, token, c.price, s));
              if (s.permissions()) throw new Error(`the Shop asked for ${s.permissions()} permissions, not none`);
            },
          }).toSpliced(1, 0, bar.step),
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
              const { mana } = await fundsOf(c.chain, c.a.address);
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
              // Buy can be off for other reasons, so the Shop has to give this one: on the page, or once the purchase is open.
              if (await buyButton(page).isEnabled()) {
                await buyButton(page).click();
                await appears(page, s, page.getByTestId("buy-modal"));
                await page.getByTestId("buy-modal").getByTestId("mana-short").waitFor({ timeout: PAGE_MS });
                await s.shot("the purchase");
                if (await page.locator('[data-testid="buy-modal-buy"]:not([disabled])').count()) throw new Error("Buy can be pressed");
              }
              return mustSay(await text(page, "mana-short"), /doesn['’]t cover this price/);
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
    needsGas({ v: "e", title: "right after giving the permission, only the relay pays the gas", roles: { a: buys }, sends: "both", steps: (c: Context) => first(c, true) }, WHO_PAID),
    {
      v: "f", title: "the relay refuses, so the buyer chooses to pay the fee", roles: { b: buys }, note: STAGED_RELAY, staged: STAGED_LISTING, sends: "both",
      steps(c: Context) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          ...onSale(c, c.a, () => token, c.price),
          allowsMarketplace(c, c.b, true),
          ...sale(c, { from: c.a, to: c.b }, () => token, {
            name: "B buys it, the relay refuses, and B chooses to pay the fee", by: c.b,
            stops: (asked) => onlyOf(c.a, token, accepts("listing", [{ asset: token, price: c.price }], true))(asked),
            asks: whenRelayIsDown((gas) => (asked) => onlyOf(c.a, token, accepts("listing", [{ asset: token, price: c.price }], gas))(asked)),
            async run(s) {
              await fakeRelay(c.b, "refuses");
              await choosesToPayFee(c.b.page, s, () => c.b.wallet.sent.length, () => buyTokenWithMana(c.b.page, c.sites, token, c.price, s));
            },
          }),
        ];
      },
    },
    { v: "g", title: "an email account that holds MANA", roles: { a: `${buys} with an email account` }, email: true as const, staged: `${STAGED_LISTING} ${STAGED_FUNDS}`, steps: (c: Context) => [seesFunds(c, c.a, "5"), ...first(c, true)] },
    {
      v: "h", title: "an email account with no MANA", roles: { a: "looks at it with an email account" }, email: true as const, staged: STAGED_LISTING,
      steps(c: Context) {
        let token!: Token;
        return [
          holds(c, c.b, (t) => (token = t)),
          ...onSale(c, c.b, () => token, c.price),
          {
            name: "The page says “Not for Sale”, with no way to buy it or to make an offer", part: "then",
            actor: "A",
            async run() {
              const { page } = c.a;
              // It says the same of a token that nobody sells, and offers something only once it has read what the account
              // holds: what it shows counts after both.
              const reads = [
                page.waitForResponse(async (r) => /\/v1\/nfts$/.test(new URL(r.url()).pathname) && ((await r.json()) as { data?: ResaleRow[] }).data?.some((row) => row.nft.tokenId === token.tokenId && row.order) === true, { timeout: PAGE_MS }),
                page.waitForResponse((r) => AMOY.rpc.test(r.url()) && !!r.request().postData()?.toLowerCase().includes(`70a08231${c.a.address.slice(2).toLowerCase().padStart(64, "0")}`), { timeout: PAGE_MS }),
              ];
              await Promise.all([...reads, page.goto(tokenUrl(c.sites, token))]);
              await page.getByTestId("detail-not-for-sale").or(buyButton(page)).first().waitFor({ timeout: PAGE_MS });
              await page.waitForTimeout(1000);
              const offers = [buyButton(page), page.getByTestId("cta-make-offer")];
              for (const button of offers) if (await button.count()) throw new Error(`the page offers “${(await button.first().innerText()).trim()}”`);
              return mustSay(await text(page, "detail-not-for-sale"), /not for sale/i);
            },
          },
        ];
      },
    },
    {
      v: "i", title: "from the listings of its item", roles: { a: buys },
      steps(c: Context) {
        let row!: ResaleRow;
        return [
          {
            name: "A opens an item that others resell, and sees its listings", part: "given",
            actor: "A",
            async run() {
              [row] = (await resales(c.sites)).filter((r) => r.order) as [ResaleRow];
              if (!row) throw new Error("the site has no resale today");
              await c.a.page.goto(itemUrl(c.sites, { contract: lower(row.nft.contractAddress), itemId: row.nft.itemId }));
              const listings = c.a.page.getByTestId("activity-listing");
              await listings.first().waitFor({ timeout: PAGE_MS });
              return `“${row.nft.name}”: ${await listings.count()} on sale`;
            },
          },
          {
            name: "A presses Buy on one of them, and its purchase or its page opens", part: "then",
            actor: "A",
            async run(s) {
              await c.a.page.getByTestId("activity-buy").first().click();
              const bought = c.a.page.getByTestId("buy-modal");
              await s.wait("the listing's purchase", async () => ((await bought.isVisible()) || /\/shop\/token\//.test(c.a.page.url()) ? true : undefined), PAGE_MS);
              return (await bought.isVisible()) ? "The purchase opens there" : "The token's page opens";
            },
          },
        ];
      },
    },
    waits("j", "a listing from before the marketplace of today", OLD_LISTINGS, "Someone put a token on sale long ago", "A buys it", "A owns it on chain"),
  ];
})());

const DEAD = variants("UC-12", "A token that can't be bought", [
  {
    v: "a", title: "A's own listing", roles: { a: "looks at its listing" }, staged: STAGED_LISTING, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...onSale(c, c.a, () => token, c.price),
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
    v, title: v === "c" ? "A takes it down while B has the purchase open" : "A changes the price while B has the purchase open", roles: { b: "has the purchase open" }, staged: STAGED_LISTING, sends: "both" as const,
    steps(c: Context): Step[] {
      let token!: Token;
      let off!: () => Promise<void>;
      const changed = String(Number(c.price) * 1.5);
      const buy = () => c.b.page.locator('[data-testid="buy-modal-buy"]:not([disabled])');
      return [
        holds(c, c.a, (t) => (token = t)),
        ...onSale(c, c.a, () => token, c.price, (o) => (off = o)),
        {
          name: "B opens the purchase", part: "given",
          actor: "B",
          async run(s) {
            await c.b.page.goto(tokenUrl(c.sites, token));
            await buyButton(c.b.page).waitFor({ timeout: PAGE_MS });
            await buyButton(c.b.page).click();
            await appears(c.b.page, s, buy());
            s.note(await c.b.page.getByTestId("buy-modal").innerText());
          },
        },
        c.gas ? {
          name: v === "c" ? "A takes it down" : "A changes its price", part: "when",
          actor: "A",
          asks: [(asked) => onlyOf(c.a, token, cancels(token))(asked), ...(v === "d" ? [(asked: Asked) => signs("listing", token, changed)(asked)] : [])],
          async run(s) {
            await ownerAction(c.a.page, c.sites, token, v === "c" ? "owner-remove" : "owner-edit-price", s);
            await (v === "c" ? removeListing(c.a.page, s) : listToken(c.a.page, changed, s));
            await listedAt(c, s, token, v === "c" ? null : parseEther(changed));
          },
        } : {
          name: v === "c" ? "A takes it down" : "A changes its price", part: "when",
          actor: "Staged",
          async run() {
            await off();
            if (v === "c") return "B's window is told that it isn't on sale";
            await showStaged(c.b.page, await stagedTrade(c, "listing", c.a, token, changed));
            return `It now costs ${changed} MANA, in a new listing`;
          },
        },
        {
          name: v === "d" ? "B presses Buy and Authorize if offered. The Shop explains that the price changed or the listing ended without asking the wallet" :
            "B presses Buy and Authorize if offered. The Shop says the listing ended without asking the wallet", part: "then",
          actor: "B",
          run: s => tryOldPurchase(c.b, s, v === "d"),
        },
      ];
    },
  })),
  onlyForReal(waits("e", "the listing expired", GAS, "A put it on sale until yesterday", "B opens its page", "It can't be bought", { b: "looks at A's token" }), (c) => {
    let token!: Token;
    let ends!: number;
    return [
      holds(c, c.a, (t) => (token = t)),
      sellPermission(c, c.a, true),
      {
        name: `A has it on sale for ${c.price} MANA, for two minutes`, part: "given",
        actor: "Chain",
        async run(s) {
          ends = await listsUntil(c, c.a, token, c.price, 120);
          s.note("The Shop's form lists for a day at least, so A's key signed this listing outside it, and the Shop took it as any other");
        },
      },
      canBuy(c, c.b, () => token, c.price),
      {
        name: "Its two minutes are over", part: "when",
        actor: "Chain",
        async run() {
          await new Promise((done) => setTimeout(done, Math.max(0, ends - Date.now()) + 5000));
          return "Nobody bought it, and nobody took it down";
        },
      },
      cantBuy(c, c.b, () => token),
    ];
  }),
  onlyForReal(waits("f", "A transferred it after putting it on sale", GAS, "A put it on sale, and then transferred it", "B opens its page", "It can't be bought", { b: "gets the token" }), (c) => {
    let token!: Token;
    return [
      holds(c, c.a, (t) => (token = t)),
      ...onSale(c, c.a, () => token, c.price),
      {
        name: "A transfers it to B, outside the Shop", part: "when",
        actor: "Chain",
        async run(s) {
          await moveToken(c, c.a, token, c.b.address);
          await s.wait("the Shop to show that B holds it", async () => ((await tokenRecord(c.sites, token))?.owner === lower(c.b.address) ? true : undefined), INDEXED_MS);
        },
      },
      cantBuy(c, c.a, () => token),
      {
        name: "B can put it up for sale, and isn't offered A's listing", part: "then",
        actor: "B",
        async run() {
          await c.b.page.goto(tokenUrl(c.sites, token));
          await c.b.page.getByTestId("owner-resell").waitFor({ timeout: PAGE_MS });
          if (await buyButton(c.b.page).isVisible()) throw new Error("B is offered to buy its own token");
        },
      },
    ];
  }),
]);

/** `x`'s dialog for a token's sale, open from its page. */
const openSale = async (c: Context, x: Person, token: Token, s: StepTools) => {
  await ownerAction(x.page, c.sites, token, "owner-resell", s);
  await appears(x.page, s, x.page.getByTestId("shop-sell").getByLabel("Price"));
};
/** `x`'s first sale in the collection. */
function firstSale(c: Context, x: Person): Step[] {
  let token!: Token;
  return [
    holds(c, x, (t) => (token = t)),
    sellPermission(c, x, false),
    {
      name: `${x.name} puts it up for sale, and is asked for a permission first`, part: "when",
      actor: x.name,
      stops: letsSell(c.item.contract),
      asks: [letsSell(c.item.contract), (asked) => signs("listing", token, c.price)(asked)],
      async run(s) {
        await ownerAction(x.page, c.sites, token, "owner-resell", s);
        await prepare(c, "sell", x, token, c.price);
        await listToken(x.page, c.price, s);
      },
    },
    ownerPage(x, () => token, c.price),
    canBuy(c, otherThan(c, x), () => token, c.price),
  ];
}
const SELL = variants("UC-13", "Put an item up for sale", [
  {
    v: "a", title: "first time in a collection, so the Shop asks for a permission", roles: { b: sells }, sends: "both", steps: (c) => firstSale(c, c.b),
  },
  {
    v: "b", title: "already authorized", roles: { a: sells }, sends: "both",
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
        ownerPage(c.a, () => token, c.price),
        canBuy(c, c.b, () => token, c.price),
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
          asks: [(asked) => signs("listing", token, c.price)(asked)],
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
    v: "e", title: "there is an open offer on it", roles: { a: sells }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
        ...(c.gas ? [sellPermission(c, c.a, true)] : []),
        {
          name: "A puts it up for sale all the same", part: "then",
          actor: "A",
          stops: (asked) => either(letsSell(c.item.contract), signs("listing", token, c.price))(asked),
          asks: [(asked) => signs("listing", token, c.price)(asked)],
          async run(s) {
            await openSale(c, c.a, token, s);
            const words = (await c.a.page.getByTestId("shop-sell").innerText()).replace(/\s+/g, " ");
            s.note(/offer|bid/i.test(words) ? `The dialog speaks of the offer: “${words}”` : "The dialog doesn't mention the offer");
            await listToken(c.a.page, c.price, s);
          },
        },
        ownerPage(c.a, () => token, c.price),
        canBuy(c, c.b, () => token, c.price),
      ];
    },
  },
  { v: "f", title: "an email account", roles: { a: `${sells} with an email account` }, email: true, staged: STAGED_OWNER, steps: (c) => firstSale(c, c.a) },
  {
    v: "g", title: "a token that was reported can't be sold, only transferred", roles: { a: sells }, note: "Staged: the site's answer that the token was reported.",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "Its page says so, and doesn't let A sell it", part: "when",
          actor: "A",
          async run() {
            await stage(c.a.page, /\/v1\/reported-tokens\//, (real) => ({ ...real, ok: true, data: { reported: true } }));
            await c.a.page.goto(tokenUrl(c.sites, token));
            await c.a.page.getByTestId("token-reported").waitFor({ timeout: PAGE_MS });
            await c.a.page.getByTestId("owner-transfer").waitFor({ timeout: PAGE_MS });
            if (await c.a.page.getByTestId("owner-resell").isVisible()) throw new Error("the page offers to put it on sale");
            return mustSay(await text(c.a.page, "token-reported"), /reported as stolen/);
          },
        },
        {
          name: "A can still transfer it", part: "then",
          actor: "A",
          run: async (s) => {
            await opensTransfer(c, c.a, token, s);
          },
        },
      ];
    },
  },
]);

const NEW_PRICE = "1.5";
/** A sets another price for what it has on sale. */
function anotherPrice(c: Context): Step[] {
  let token!: Token;
  return [
    holds(c, c.a, (t) => (token = t)),
    ...listedByOwner(c, c.a, () => token, c.price),
    {
      name: "A sets another price, and takes the old listing down first", part: "when",
      actor: "A",
      stops: (asked) => onlyOf(c.a, token, cancels(token))(asked),
      asks: [(asked) => onlyOf(c.a, token, cancels(token))(asked), (asked) => signs("listing", token, NEW_PRICE)(asked)],
      async run(s) {
        await ownerAction(c.a.page, c.sites, token, "owner-edit-price", s);
        await prepare(c, "change price", c.a, token, NEW_PRICE);
        await listToken(c.a.page, NEW_PRICE, s);
      },
    },
    ownerPage(c.a, () => token, NEW_PRICE),
    canBuy(c, c.b, () => token, NEW_PRICE),
  ];
}
/** A takes down what it has on sale. */
function takesDown(c: Context): Step[] {
  let token!: Token;
  return [
    holds(c, c.a, (t) => (token = t)),
    ...listedByOwner(c, c.a, () => token, c.price),
    {
      name: "A takes it down", part: "when",
      actor: "A",
      stops: (asked) => onlyOf(c.a, token, cancels(token))(asked),
      async run(s) {
        await ownerAction(c.a.page, c.sites, token, "owner-remove", s);
        await prepare(c, "remove", c.a, token);
        await removeListing(c.a.page, s);
      },
    },
    ownerPage(c.a, () => token, "off"),
    cantBuy(c, c.b, () => token),
  ];
}
const EDIT = [
  ...variants("UC-14", "Change the price", [
    {
      v: "a", title: "a wallet account", roles: { a: sells }, staged: STAGED_LISTING, sends: "both", steps: (c) => anotherPrice(c),
    },
    {
      v: "b", title: "the relay is down, so the wallet pays", roles: { a: sells }, note: STAGED_RELAY, staged: STAGED_LISTING, sends: "both",
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          ...listedByOwner(c, c.a, () => token, c.price),
          {
            name: "A sets another price, the relay refuses, and A chooses to pay the fee", part: "when",
            actor: "A",
            stops: (asked) => onlyOf(c.a, token, cancels(token, true))(asked),
            asks: [...whenRelayIsDown((gas) => (asked) => onlyOf(c.a, token, cancels(token, gas))(asked)), (asked) => signs("listing", token, NEW_PRICE)(asked)],
            async run(s) {
              await fakeRelay(c.a, "refuses");
              await ownerAction(c.a.page, c.sites, token, "owner-edit-price", s);
              await listToken(c.a.page, NEW_PRICE, s).catch(() => {});
              await paysTheFee(c.a, s, "shop-sell-pays", /^Pay the fee yourself$/, () => finishListing(c.a.page, s));
            },
          },
          ownerPage(c.a, () => token, NEW_PRICE),
          canBuy(c, c.b, () => token, NEW_PRICE),
        ];
      },
    },
    { v: "c", title: "an email account", roles: { a: `${sells} with an email account` }, email: true, staged: `${STAGED_OWNER} ${STAGED_LISTING}`, steps: (c) => anotherPrice(c) },
    {
      v: "d", title: "the listing changes or sells meanwhile", roles: { a: sells },
      note: "The browser sees a listing replaced at a different price, then a separate listing sold to B.",
      steps(c) {
        let token!: Token;
        const fixture = (sold: boolean): Step => ({
          name: sold ? "Sold to B while A reviews the new price, the item cannot be listed again by A"
            : "Replaced while A reviews the new price, only the replacement listing remains",
          part: sold ? "then" : "when", actor: "A", onFailure: "goes on",
          async run(s) {
            const { page, wallet, cut } = c.a;
            const requests = wallet.wanted.length;
            const posted = cut.length;
            const original = await previewListing(c, token, c.price);
            const remove = await showStaged(page, original);
            let close: (() => Promise<void>) | undefined;
            try {
              await ownerAction(page, c.sites, token, "owner-edit-price", s);
              await reviewListing(page, NEW_PRICE, s);
              if (!original.shown) throw new Error("The review did not use the staged listing");
              await remove();
              const other = sold ? null : await previewListing(c, token, "2");
              if (other) close = await showStaged(page, other);
              else await seesOwner(c.a, AMOY, token, c.b.address);
              const confirm = page.getByTestId("shop-sell-confirm").getByRole("button", { name: /^(Sell for|Put up for sale)/ });
              if (await confirm.isVisible()) await confirm.click({ timeout: PAGE_MS });
              const words = await listingWarning(page, s, sold);
              await s.shot(sold ? "the sale to B" : "the replacement listing");
              if (await confirm.isVisible() || wallet.wanted.length !== requests || cut.length !== posted) throw new Error("A could still submit the old review. " + words);
              const orders = await page.evaluate(async ({ contract, tokenId }) => {
                const response = await fetch("/shop-api/v1/orders?" + new URLSearchParams({ contractAddress: contract, tokenId, status: "open" }));
                if (!response.ok) {
                  await response.body?.cancel();
                  throw new Error("Cannot read open listings");
                }
                return (await response.json()).data as { tradeId: string }[];
              }, { contract: token.contract, tokenId: token.tokenId });
              if (other ? orders.length !== 1 || orders[0]?.tradeId !== other.id : orders.length !== 0) throw new Error(`The Shop shows ${orders.length} open listings after the change. ${words}`);
              return `${words} — ${orders.length} open listings`;
            } finally {
              await remove();
              await close?.();
            }
          },
        });
        return [
          holds(c, c.a, (t) => (token = t)),
          { name: "A has granted permission to list the item", part: "given", actor: "Staged",
            run: () => seesApproval(c.a, AMOY, { contract: token.contract, owner: c.a.address, operator: MARKETPLACE }) },
          fixture(false), fixture(true),
        ];
      },
    },
  ]),
  ...variants("UC-15", "Take it down", [
    {
      v: "a", title: "a wallet account", roles: { a: sells }, staged: STAGED_LISTING, sends: "both",
      steps: (c) => takesDown(c),
    },
    {
      v: "b", title: "the relay is down, so the wallet pays", roles: { a: sells }, note: STAGED_RELAY, staged: STAGED_LISTING, sends: "both",
      steps(c) {
        let token!: Token;
        return [
          holds(c, c.a, (t) => (token = t)),
          ...listedByOwner(c, c.a, () => token, c.price),
          {
            name: "A takes it down, the relay refuses, and A chooses to pay the fee", part: "when",
            actor: "A",
            stops: (asked) => onlyOf(c.a, token, cancels(token, true))(asked),
            asks: whenRelayIsDown((gas) => (asked) => onlyOf(c.a, token, cancels(token, gas))(asked)),
            async run(s) {
              await fakeRelay(c.a, "refuses");
              await ownerAction(c.a.page, c.sites, token, "owner-remove", s);
              await removeListing(c.a.page, s).catch(() => {});
              await paysTheFee(c.a, s, "shop-gasless-failed", /^Pay the fee yourself$/, () => finishRemoving(c.a.page, s));
            },
          },
          ownerPage(c.a, () => token, "off"),
          cantBuy(c, c.b, () => token),
        ];
      },
    },
    { v: "c", title: "an email account", roles: { a: `${sells} with an email account` }, email: true, staged: `${STAGED_OWNER} ${STAGED_LISTING}`, steps: (c) => takesDown(c) },
    waits("d", "a listing from before the marketplace of today", OLD_LISTINGS, "A put a token on sale long ago", "A takes it down, and its wallet pays", "It can't be bought any more", { a: sells }),
  ]),
];
/** The dialog that says the relay can't send it: `x` goes on, its own wallet pays, and the dialog gets to its end. */
async function paysTheFee(x: Person, s: StepTools, testId: string, name: RegExp, finish: () => Promise<void>): Promise<void> {
  const sent = x.wallet.sent.length;
  const pay = x.page.getByRole("button", { name });
  await appears(x.page, s, x.page.getByTestId(testId).and(x.page.locator(":visible")).or(pay).first());
  await s.shot("the relay can't send it, and the wallet can");
  await pay.click();
  await s.wait("the wallet to send it", async () => (x.wallet.sent.length > sent ? true : undefined), PAGE_MS);
  await finish();
}

/** A's first offer, on a token of B's: the Shop asks for the permission to spend its MANA before the offer. */
function firstOffer(c: Context): Step[] {
  let token!: Token;
  let from = 0;
  return [
    holds(c, c.b, (t) => (token = t)),
    allowsMarketplace(c, c.a, false),
    {
      name: "A makes an offer on it, and is asked for a permission first", part: "when",
      actor: "A",
      stops: letsSpendMana(MARKETPLACE, c.price),
      asks: [letsSpendMana(MARKETPLACE, c.price), (asked) => signs("offer", token, c.price)(asked)],
      async run(s) {
        from = aboutNow();
        await prepare(c, "offer", c.a, token, c.price);
        await makeOffer(c.a.page, c.sites, token, c.price, s);
        await holdsOffer(c, s, c.a, token, c.price);
      },
    },
    bidderPage(c.a, () => token, c.price),
    offerNotice(c, c.b, c.price, () => from),
  ];
}
const OFFER = variants("UC-16", "Make an offer", [
  {
    v: "a", title: "first time, so the Shop asks for a permission", roles: { a: offers }, sends: "both", steps: (c) => firstOffer(c),
  },
  {
    v: "b", title: "already authorized", roles: { b: offers }, sends: "both",
    steps(c) {
      let token!: Token;
      let from = 0;
      return [
        holds(c, c.a, (t) => (token = t)),
        allowsMarketplace(c, c.b, true),
        {
          name: "B makes an offer on it with one signature", part: "when",
          actor: "B",
          stops: (asked) => signs("offer", token, c.price)(asked),
          async run(s) {
            from = aboutNow();
            await prepare(c, "offer", c.b, token, c.price);
            await makeOffer(c.b.page, c.sites, token, c.price, s);
            await holdsOffer(c, s, c.b, token, c.price);
          },
        },
        bidderPage(c.b, () => token, c.price),
        offerNotice(c, c.a, c.price, () => from),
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
    v: "d", title: "a second offer on the same token, which takes cancelling the first", roles: { b: offers }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let token!: Token;
      let from = 0;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
        {
          name: "B opens Make offer again, and is told that it has one", part: "when",
          actor: "B",
          async run(s) {
            const { page } = c.b;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("cta-make-offer").waitFor({ timeout: PAGE_MS });
            await s.shot("the token's page, with an offer of B's");
            await page.getByTestId("cta-make-offer").click();
            const dialog = page.getByRole("dialog");
            const [has, amount] = [dialog.getByText(/You already have an offer on this/).first(), dialog.getByLabel("Offer amount")];
            // The form shows, and sends nothing, until the Shop has read B's offers.
            await appears(page, s, has).catch(async (e) => {
              throw (await amount.isVisible()) ? new Error("the Shop goes on showing B the form for a second offer") : e;
            });
            return mustSay((await dialog.innerText()).replace(/\s+/g, " "), new RegExp(`already have an offer on this ${c.price} MANA.*cancel it first`, "i"));
          },
        },
        {
          name: "B cancels the one it has from there", part: "when",
          actor: "B",
          stops: (asked) => onlyOf(c.b, token, cancels(token))(asked),
          async run(s) {
            await c.b.page.getByRole("dialog").getByRole("button", { name: /^Cancel it$/ }).click();
            await confirmCancelling(c.b.page, s);
          },
        },
        bidderPage(c.b, () => token, null),
        {
          name: "B makes another offer, of half as much", part: "then",
          actor: "B",
          asks: [(asked) => signs("offer", token, "0.5")(asked)],
          async run(s) {
            await noOffersLeft(c, s, token);
            from = aboutNow();
            await makeOffer(c.b.page, c.sites, token, "0.5", s);
            await holdsOffer(c, s, c.b, token, "0.5");
          },
        },
        bidderPage(c.b, () => token, "0.5"),
        offerNotice(c, c.a, "0.5", () => from),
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
  {
    v: "h", title: "an email account that holds MANA", roles: { a: `${offers} with an email account` }, email: true, staged: STAGED_FUNDS,
    steps: (c) => [seesFunds(c, c.a, "5"), ...firstOffer(c)],
  },
  {
    v: "i", title: "the account changes before it confirms", email: true, secondEmail: true,
    roles: { a: "reviews an offer with an email account" },
    note: "The balance and permission are staged. A second email sign-in replaces the first during the last balance check.",
    steps(c) {
      let token!: Token;
      let before!: string[];
      const bids = async () => {
        const rows = await offersOn(c.sites, token);
        if (!rows) throw new Error("Cannot check which offers are open");
        return rows.map(({ id }) => id).sort();
      };
      return [
        holds(c, c.b, (t) => (token = t)),
        seesFunds(c, c.a, "5"),
        {
          name: "A has permission and reviews the offer for B's item", part: "given", actor: "A",
          async run(s) {
            before = await bids();
            await seesAllowance(c.a, MARKETPLACE, parseEther("5"), AMOY);
            const { page } = c.a;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("cta-make-offer").click({ timeout: PAGE_MS });
            const dialog = page.getByRole("dialog");
            await dialog.getByLabel("Offer amount").fill(c.price);
            await dialog.getByRole("button", { name: /^Send offer$/ }).and(page.locator(":enabled")).waitFor({ timeout: PAGE_MS });
            await s.shot("the first account's offer");
          },
        },
        {
          name: "Another account signs in while the Shop checks the amount before signing", part: "when", actor: "A",
          async run(s) {
            if (!c.changeEmail) throw new Error("The second sign-in is missing");
            const { page, wallet, cut } = c.a;
            const dialog = page.getByRole("dialog");
            const requests = wallet.wanted.length;
            const posts = cut.length;
            let paused = false;
            let resume!: () => void;
            const gate = new Promise<void>((resolve) => { resume = resolve; });
            const restore = await watchMana(c.a, parseEther("5"), async () => {
              paused = true;
              await gate;
              return "balance";
            });
            try {
              await dialog.getByRole("button", { name: /^Send offer$/ }).click();
              await s.wait("the final balance check", async () => paused || undefined, PAGE_MS);
              await c.changeEmail();
            } finally {
              resume();
              await restore();
            }
            await s.wait("the first review to close or explain why it stopped", async () =>
              !await dialog.isVisible() || await dialog.getByRole("alert").first().isVisible() || await dialog.getByLabel("Offer amount").isVisible() ? true : undefined, PAGE_MS);
            await s.shot("the offer after the sign-in changed");
            if (requests !== wallet.wanted.length || posts !== cut.length) throw new Error("The previous offer reached a signer or was submitted under the changed sign-in");
            if (await dialog.getByRole("button", { name: /^Sign offer$/ }).isVisible()) throw new Error("The other account can sign the previous offer");
          },
        },
        {
          name: "Neither account signed or published the offer", part: "then", actor: "A",
          async run() {
            if (c.a.wallet.wanted.length || c.a.cut.length) throw new Error("The Shop requested a signature or tried to publish the offer");
            if ((await bids()).join() !== before.join()) throw new Error("The open offers changed after the account switch");
            return "No signing requests and no new offer";
          },
        },
      ];
    },
  },
]);

const noOfferToAccept = (c: Context, token: () => Token, x = c.a): Step => ({
  name: `${x.name} has no offer to accept`, part: "then",
  actor: x.name,
  async run(s) {
    await noOffersLeft(c, s, token());
    await x.page.goto(`${tokenUrl(c.sites, token())}/bids`);
    await x.page.getByTestId("shop-empty").waitFor({ timeout: PAGE_MS });
    if (await x.page.getByRole("button", { name: /^Accept$/ }).count()) throw new Error(`the token's offers still let ${x.name} accept one`);
  },
});
/** `x` cancels its open offer on a token of the other one's. */
function cancelsIt(c: Context, x: Person): Step[] {
  let token!: Token;
  const owner = otherThan(c, x);
  return [
    holds(c, owner, (t) => (token = t)),
    ...offered(c, x, owner, () => token, c.price),
    { name: `${x.name} cancels it from My items`, part: "when", actor: x.name, stops: (asked) => onlyOf(x, token, cancels(token))(asked), async run(s) {
      await prepare(c, "cancel offer", x, token);
      await cancelOffer(x.page, c.sites, token, s);
    } },
    bidderPage(x, () => token, null),
    noOfferToAccept(c, () => token, owner),
  ];
}
const CANCEL = variants("UC-17", "Cancel an offer", [
  {
    v: "a", title: "a wallet account", roles: { b: "cancels its offer" }, staged: STAGED_OFFER, sends: "both",
    steps: (c) => cancelsIt(c, c.b),
  },
  {
    v: "b", title: "the relay is down, so the wallet pays", roles: { b: "cancels its offer" }, note: STAGED_RELAY, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
        {
          name: "B cancels it, the relay refuses, and B chooses to pay the fee", part: "when",
          actor: "B",
          stops: (asked) => onlyOf(c.b, token, cancels(token, true))(asked),
          asks: whenRelayIsDown((gas) => (asked) => onlyOf(c.b, token, cancels(token, gas))(asked)),
          async run(s) {
            await fakeRelay(c.b, "refuses");
            await cancelOffer(c.b.page, c.sites, token, s).catch(() => {});
            await paysTheFee(c.b, s, "shop-cancel-offer-pays", /^Pay the fee yourself$/, () => finishCancelling(c.b.page, s));
          },
        },
        bidderPage(c.b, () => token, null),
        noOfferToAccept(c, () => token),
      ];
    },
  },
  { v: "c", title: "an email account", roles: { a: "cancels its offer with an email account", b: "owns the token" }, email: true, staged: STAGED_OFFER, steps: (c) => cancelsIt(c, c.a) },
]);

type SellerState = { nonce: number; pol: bigint; sent: number; requests: number; relays: number };
export function relayAcceptance(seller: Hex, before: SellerState, after: SellerState, receipt: { from: string; status: string; gasUsed: bigint }, calls = 1) {
  if (after.requests !== before.requests + calls || after.relays !== before.relays + calls) throw new Error("expected " + calls + " wallet and " + calls + " relay requests");
  if (receipt.status !== "success" || receipt.gasUsed <= 0n) throw new Error("the relay transaction did not succeed");
  if (lower(receipt.from) === lower(seller) || after.sent !== before.sent || after.nonce !== before.nonce || after.pol !== before.pol) {
    throw new Error("the seller sent a transaction, or its nonce or POL changed");
  }
  return `The relay used ${receipt.gasUsed} gas. The seller sent nothing and kept the same nonce and POL balance`;
}

/** `calls`: what the relay sends for the seller, with its permission when it had none. */
async function acceptsByRelay(c: Context, seller: Person, token: Token, s: StepTools, calls = 1) {
  const { chain } = c;
  const state = async (): Promise<SellerState> => {
    const [nonce, pol] = await Promise.all([chain.getTransactionCount({ address: seller.address }), chain.getBalance({ address: seller.address })]);
    return { nonce, pol, sent: seller.wallet.submissions, requests: seller.wallet.wanted.length, relays: seller.relayed.length };
  };
  const before = await state();
  const replies = seller.relay.length;
  await acceptOffer(seller.page, c.sites, token, c.price, s, true, true);
  const responses = seller.relay.slice(replies);
  const response = responses.at(-1);
  if (responses.length !== calls || !response?.hash || response.status < 200 || response.status >= 300) throw new Error("the relay didn't answer the acceptance once, with a transaction hash");
  const hash = response.hash;
  const receipt = await chain.waitForTransactionReceipt({ hash, timeout: CHAIN_MS });
  if (lower(receipt.transactionHash) !== lower(hash)) throw new Error("the receipt belongs to a different transaction");
  return relayAcceptance(seller.address, before, await state(), receipt, calls);
}

/** A accepts B's offer. Only the wallet case also checks who paid. */
function acceptsIt(c: Context, lets: Step, checkRelay: boolean): Step[] {
  let token!: Token;
  return [
    holds(c, c.a, (t) => (token = t)),
    lets,
    ...offered(c, c.b, c.a, () => token, c.price),
    ...sale(c, { from: c.a, to: c.b }, () => token, {
      name: "A reviews it, types its amount and accepts it", by: c.a,
      stops: (asked) => checkRelay
        ? relayedOffer(c.a.address, () => lastOf(c.b, token), token, c.price)(asked)
        : onlyOf(c.b, token, accepts("offer", [{ asset: token, price: c.price }], false))(asked),
      run: (s) => checkRelay ? acceptsByRelay(c, c.a, token, s) : acceptOffer(c.a.page, c.sites, token, c.price, s),
    }),
    notified(c, c.b, "the offer was accepted", accepted(() => token)),
  ];
}
const ACCEPT = variants("UC-18", "Accept an offer", [
  {
    v: "a", title: "a wallet account, with the relay paying the gas", roles: { a: "accepts the offer" }, staged: STAGED_OFFER, sends: "both",
    steps: (c) => acceptsIt(c, sellPermission(c, c.a, true), true),
  },
  onlyForReal(waits("b", "first time in that collection", "a pass that spends gas: a staged offer to B would have to be A's, whose MANA the marketplace can't spend", "B doesn't let the marketplace sell this collection, and there is an offer on its token", "B accepts it", "The Shop asks for the permission first, and then to accept it", { b: "accepts the offer" }), (c) => {
    let token!: Token;
    return [
      holds(c, c.b, (t) => (token = t)),
      sellPermission(c, c.b, false),
      ...offered(c, c.a, c.b, () => token, c.price),
      ...sale(c, { from: c.b, to: c.a }, () => token, {
        name: "B accepts it, and is asked for a permission first", by: c.b,
        stops: letsSell(c.item.contract),
        asks: [letsSell(c.item.contract), (asked) => relayedOffer(c.b.address, () => lastOf(c.a, token), token, c.price)(asked)],
        run: (s) => acceptsByRelay(c, c.b, token, s, 2),
      }),
      notified(c, c.a, "the offer was accepted", accepted(() => token)),
    ];
  }),
  {
    v: "c", title: "an email account", roles: { a: "accepts the offer with an email account" }, email: true, staged: `${STAGED_OWNER} ${STAGED_OFFER}`,
    steps: (c) =>
      acceptsIt(c, {
        name: "A lets the marketplace sell its items of the collection", part: "given", actor: "Staged",
        run: () => seesApproval(c.a, AMOY, { contract: c.item.contract, owner: c.a.address, operator: MARKETPLACE }),
      }, false),
  },
  {
    v: "d", title: "from the offers on its page", roles: { a: "accepts the offer" }, note: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
        {
          name: "A opens the offers on its token's page, and one of them", part: "then",
          actor: "A",
          async run(s) {
            const { page } = c.a;
            await page.goto(tokenUrl(c.sites, token));
            await page.getByTestId("item-activity").getByRole("tab", { name: "Offers" }).click({ timeout: PAGE_MS });
            await page.getByTestId("activity-offer").first().waitFor({ timeout: PAGE_MS });
            await s.shot("the offers on the token's page");
            await page.getByTestId("activity-review-offers").first().click();
            await page.waitForURL(/\/bids/, { timeout: PAGE_MS });
            await page.getByRole("button", { name: /^Accept$/ }).first().waitFor({ timeout: PAGE_MS });
            return "It can be accepted from there";
          },
        },
      ];
    },
  },
  waits("e", "an offer from before the marketplace of today", OLD_OFFERS, "Someone made an offer on A's token long ago", "A accepts it, and its wallet pays", "The one who made it owns the token", { a: "accepts the offer" }),
]);

/** Opens the review of the only offer on `x`'s token, from the token's offers. */
const openReview = async (c: Context, x: Person, token: Token, s: StepTools) => {
  await x.page.goto(`${tokenUrl(c.sites, token)}/bids`);
  const accept = x.page.getByRole("button", { name: /^Accept$/ }).first();
  await accept.waitFor({ timeout: PAGE_MS });
  await accept.scrollIntoViewIfNeeded();
  await s.shot("the token's offers");
  await accept.click();
  await x.page.getByTestId("shop-accept").or(x.page.getByTestId("shop-accept-confirm")).first().waitFor({ timeout: PAGE_MS });
};
const reviewSays = async (x: Person) => (await x.page.getByRole("dialog").first().innerText()).replace(/\s+/g, " ");
/**
 * Types the amount, presses Accept offer and then Authorize, each when it can, and returns the dialog's words once it has
 * settled. The Shop reads whether the buyer can pay while the form is open, and may put its notice in the form's place at any
 * moment. It lets A accept before it knows, so A gives it a moment first, as a person would.
 */
const triesToAccept = async (x: Person, price: string, s: StepTools) => {
  const confirm = x.page.getByTestId("shop-accept-confirm");
  const amount = confirm.getByLabel("Enter the offer amount to confirm");
  const notice = x.page.getByTestId("shop-accept-blocked");
  if (await notice.waitFor({ timeout: 5000 }).then(() => true, () => false)) return reviewSays(x);
  /** Goes on to a control of the form, or says that the notice took its place. */
  const goesTo = async (control: Locator): Promise<boolean> => {
    await control.or(notice).first().waitFor({ timeout: PAGE_MS });
    return !(await notice.isVisible());
  };
  /** Acts on the form. The notice may take its place meanwhile, and then what failed there says nothing. */
  const does = async (act: () => Promise<void>): Promise<boolean> => {
    const failed = await Promise.race([act().then(() => null, (e: Error) => e), notice.waitFor({ timeout: 2 * PAGE_MS }).then(() => null, () => null)]);
    if (await notice.isVisible()) return false;
    if (failed) throw failed;
    return true;
  };
  const accept = confirm.getByRole("button", { name: /^Accept offer$/, disabled: false });
  if (!(await goesTo(amount)) || !(await does(() => amount.fill(price, { timeout: PAGE_MS }))) || !(await goesTo(accept))) return reviewSays(x);
  await s.shot("the offer, before accepting it");
  if (!(await does(() => accept.click({ timeout: PAGE_MS })))) return reviewSays(x);
  const authorize = x.page.getByRole("dialog").getByRole("button", { name: /^Authorize$/, disabled: false });
  if ((await authorize.or(notice).first().waitFor({ timeout: 8000 }).then(() => true, () => false)) && !(await notice.isVisible())) {
    await s.shot("the permission, before giving it");
    if (await does(() => authorize.click({ timeout: PAGE_MS }))) await notice.waitFor({ timeout: 6000 }).catch(() => {});
  }
  await s.shot("what the Shop says");
  return reviewSays(x);
};
const REFUSED = variants("UC-19", "An offer that can't be accepted", [
  {
    v: "a", title: "the token is on sale", roles: { a: "tries to accept it" }, staged: `${STAGED_OFFER} The listing is staged too.`, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
        ...onSale(c, c.a, () => token, "2"),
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
    v: "b", title: "B no longer has the MANA", roles: { a: "tries to accept it" }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let token!: Token;
      let had = 0n;
      const amount = c.gas ? c.price : "50";
      return [
        holds(c, c.a, (t) => (token = t)),
        // With it off, the Shop would ask for that permission first.
        sellPermission(c, c.a, true),
        ...(c.gas ? [
          ...offered(c, c.b, c.a, () => token, amount),
          {
            name: "B spends its MANA", part: "given",
            actor: "Chain",
            async run() {
              had = (await fundsOf(c.chain, c.b.address)).mana;
              const spent = had - parseEther(amount) / 2n;
              await sendMana(c, c.b, spent, c.a.address);
              return `B sends A ${formatEther(spent)} MANA, and keeps half of what it offered`;
            },
          } satisfies Step,
        ] : [
          allowsMarketplace(c, c.b, true),
          {
            name: "B holds less than 50 MANA", part: "given",
            actor: "Chain",
            async run() {
              const { mana } = await fundsOf(c.chain, c.b.address);
              if (mana >= parseEther("50")) throw new Error(`B holds ${formatEther(mana)} MANA`);
              return `B holds ${formatEther(mana)} MANA`;
            },
          } satisfies Step,
          ...offered(c, c.b, c.a, () => token, amount),
        ]),
        {
          name: "A tries to accept it, and its wallet isn't asked to pay any gas", part: "then",
          actor: "A",
          onFailure: "goes on",
          async run(s) {
            await openReview(c, c.a, token, s);
            return mustSay(await triesToAccept(c.a, amount, s), /can't pay|enough MANA/i);
          },
        },
        ...(c.gas ? [{
          name: "A gives B its MANA back", part: "after", always: true,
          actor: "Chain",
          onFailure: "goes on",
          async run() {
            const { mana } = await fundsOf(c.chain, c.b.address);
            if (mana >= had) return "B still has it";
            await sendMana(c, c.a, had - mana, c.b.address);
          },
        } satisfies Step] : []),
      ];
    },
  },
  onlyForReal(waits("c", "the one who made it turned the permission off", "a pass that spends gas: B has to let the marketplace sell first, and the Shop asks for that before it looks at A's permission", "A has an open offer on B's token, and turned off the permission to spend its MANA", "B opens the offer to accept it", "The Shop says that it can't be paid, and B's wallet isn't asked to pay any gas", { b: "tries to accept it" }), (c) => {
    let token!: Token;
    return [
      holds(c, c.b, (t) => (token = t)),
      sellPermission(c, c.b, true),
      // A real offer can't be made with it off.
      ...offered(c, c.a, c.b, () => token, c.price),
      allowsMarketplace(c, c.a, false),
      {
        name: "B tries to accept it, and its wallet isn't asked to pay any gas", part: "then",
        actor: "B",
        async run(s) {
          await openReview(c, c.b, token, s);
          return mustSay(await triesToAccept(c.b, c.price, s), /can't pay|enough MANA/i);
        },
      },
    ];
  }),
  {
    v: "d", title: "the offer ended", roles: { a: "tries to accept it" }, staged: STAGED_OFFER,
    steps(c) {
      let token!: Token;
      let offer!: Staged;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price, { ended: true, got: (o) => (offer = o) }),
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
  {
    ...onlyForReal(waits("e", "A transferred the token, so the offer passes to its new owner", GAS, "B has an open offer on A's token, and A transferred it", "The new owner opens its offers", "The new owner can accept it, and A can't", { a: "transfers the token", b: "makes the offer" }), (c) => {
      const owner = c.third!;
      let token: Token | undefined;
      const its = () => token!;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: `${owner.name} can pay to send it back`, part: "given",
          actor: "Chain",
          async run() {
            const { gas } = await fundsOf(c.chain, owner.address);
            if (gas < parseEther("0.05")) throw new Error(`it holds ${formatEther(gas)} POL, and the token would stay with it`);
            return `It holds ${formatEther(gas)} POL`;
          },
        },
        ...offered(c, c.b, c.a, its, c.price),
        {
          name: `A transfers it to ${owner.name}, outside the Shop`, part: "when",
          actor: "Chain",
          async run(s) {
            await moveToken(c, c.a, its(), owner.address);
            await s.wait(`the Shop to show that ${owner.name} holds it`, async () => ((await tokenRecord(c.sites, its()))?.owner === lower(owner.address) ? true : undefined), INDEXED_MS);
          },
        },
        {
          name: `${owner.name} opens its offers, and can accept B's`, part: "then",
          actor: owner.name,
          async run(s) {
            await openReview(c, owner, its(), s);
            const confirm = owner.page.getByTestId("shop-accept-confirm");
            await confirm.getByLabel("Enter the offer amount to confirm").fill(c.price);
            await confirm.getByRole("button", { name: /^Accept offer$/, disabled: false }).waitFor({ timeout: PAGE_MS });
            // The Shop may still be reading whether B can pay it.
            await owner.page.waitForTimeout(5000);
            if (await owner.page.getByTestId("shop-accept-blocked").isVisible()) throw new Error(`the Shop says “${await reviewSays(owner)}”`);
            return "It goes up to Accept offer, and doesn't press it";
          },
        },
        {
          name: "A, who no longer owns it, can't accept it", part: "then",
          actor: "A",
          async run() {
            await c.a.page.goto(`${tokenUrl(c.sites, its())}/bids`);
            await c.a.page.getByRole("heading", { level: 1 }).first().waitFor({ timeout: PAGE_MS });
            await c.a.page.waitForTimeout(3000);
            const accept = c.a.page.getByRole("button", { name: /^Accept$/ });
            if ((await accept.count()) && (await accept.first().isEnabled())) throw new Error("A can press Accept");
          },
        },
        {
          name: "A has its token back", part: "after", always: true,
          actor: "Chain",
          onFailure: "goes on",
          run: async (s) => (token ? givenBack(c, s, c.a, owner, token) : "It had none to send"),
        },
      ];
    }),
    third: "gets the token",
    pending: async (_sites, { gas, third }) => (gas && !third ? "a third wallet: E2E_CREATOR_KEY isn't set" : null),
  },
  {
    v: "f", title: "a wrong amount in the confirmation", roles: { a: "tries to accept it" }, staged: STAGED_OFFER, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...offered(c, c.b, c.a, () => token, c.price),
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

const opensTransfer = async (c: Context, x: Person, token: Token, s: StepTools) => {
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
const sends = async (c: Context, x: Person, token: Token, address: string, s: StepTools) => {
  await opensTransfer(c, x, token, s);
  await sendTo(x.page, address, s);
};
function sendsIt(c: Context): Step[] {
  let token!: Token;
  return [
    holds(c, c.a, (t) => (token = t)),
    {
      name: "A transfers it to B's address", part: "when",
      actor: "A",
      stops: (asked) => transfers(token, c.a.address, c.b.address)(asked),
      async run(s) {
        await prepare(c, "transfer", c.a, token);
        await sends(c, c.a, token, c.b.address, s);
        await finishSending(c.a.page, s);
      },
    },
    ownerPage(c.a, () => token, "sold", "transfer"),
    ...ownedAfter(c, () => token),
  ];
}
const TRANSFER = variants("UC-20", "Transfer an item", [
  {
    v: "a", title: "a wallet account", roles: { a: "sends it to B" }, sends: "both", steps: (c) => sendsIt(c),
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
    v: "c", title: "the token is on sale", roles: { a: "sends it" }, staged: STAGED_LISTING, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        ...onSale(c, c.a, () => token, c.price),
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
    v: "d", title: "the relay is down, so the wallet pays", roles: { a: "sends it to B" }, note: STAGED_RELAY, sends: "both",
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "A transfers it, the relay refuses, and A chooses to pay the fee", part: "when",
          actor: "A",
          stops: (asked) => transfers(token, c.a.address, c.b.address, true)(asked),
          asks: whenRelayIsDown((gas) => (asked) => transfers(token, c.a.address, c.b.address, gas)(asked)),
          async run(s) {
            await fakeRelay(c.a, "refuses");
            await sends(c, c.a, token, c.b.address, s);
            await paysTheFee(c.a, s, "shop-transfer-pays", /^Pay the fee yourself$/, () => finishSending(c.a.page, s));
          },
        },
        ownerPage(c.a, () => token, "sold", "transfer"),
        ...ownedAfter(c, () => token),
      ];
    },
  },
  { v: "e", title: "an email account", roles: { a: "sends it to B with an email account" }, email: true, staged: STAGED_OWNER, steps: (c) => sendsIt(c) },
  {
    v: "f", title: "signed out", roles: { a: "sends it" }, signedOut: ["a"],
    steps(c) {
      let token!: Token;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "A opens the transfer by its link, and is asked to sign in", part: "when",
          actor: "A",
          async run(s) {
            await c.a.page.goto(`${tokenUrl(c.sites, token)}/transfer`);
            const go = c.a.page.getByRole("dialog").getByRole("button", { name: /^Sign in$/i });
            await go.waitFor({ timeout: PAGE_MS });
            await s.shot("what it says to someone who isn't signed in");
            await go.click();
            await passLogin(c.a, s);
          },
        },
        {
          name: "A is back on the transfer, and can go on", part: "then",
          actor: "A",
          async run() {
            await c.a.page.waitForURL(/\/transfer/, { timeout: PAGE_MS });
            await c.a.page.getByTestId("shop-transfer").getByLabel("Recipient address").waitFor({ timeout: PAGE_MS });
          },
        },
      ];
    },
  },
  needsGas({
    v: "g", title: "the reply is lost after signing", localOnly: true, roles: { a: "sends it to B" }, sends: "both",
    note: "The relay refusal and the lost reply are staged. The local wallet submits the transfer.",
    steps(c) {
      let token!: Token;
      let start!: bigint;
      let before = 0;
      return [
        holds(c, c.a, (t) => (token = t)),
        {
          name: "A signs the transfer and the wallet's reply is lost after submission", part: "when", actor: "A",
          stops: (asked) => transfers(token, c.a.address, c.b.address, true)(asked),
          asks: whenRelayIsDown((gas) => (asked) => transfers(token, c.a.address, c.b.address, gas)(asked)),
          async run(s) {
            await fakeRelay(c.a, "refuses");
            await sends(c, c.a, token, c.b.address, s);
            start = await c.chain.getBlockNumber({ cacheTime: 0 }) + 1n;
            const wallet = c.a.wallet;
            before = wallet.submissions;
            wallet.dropNextReply = true;
            try {
              await paysTheFee(c.a, s, "shop-transfer-pays", /^Pay the fee yourself$/, async () => {});
              if (wallet.dropNextReply) throw new Error("The wallet did not lose its reply");
            } finally { wallet.dropNextReply = false; }
          },
        },
        {
          name: "A sees that the result is uncertain and cannot send again from that screen", part: "then", actor: "A", onFailure: "goes on",
          async run(s) {
            const dialog = c.a.page.getByTestId("shop-transfer");
            const unknown = c.a.page.getByTestId("shop-transfer-unknown");
            const retry = dialog.getByRole("button", { name: /try again|retry|pay the fee|^transfer/i });
            await appears(c.a.page, s, unknown.or(retry).first());
            const words = (await dialog.innerText()).trim();
            if (!(await unknown.isVisible()) || await retry.isVisible()) throw new Error("After the missing reply A sees “" + words + "”");
            await transferMessage(c.a.page, true);
            await s.shot("the missing reply");
            await unknown.getByRole("button", { name: "Close" }).click();
            return words;
          },
        },
        ownerPage(c.a, () => token, "sold", "lost reply"),
        ...ownedAfter(c, () => token),
        {
          name: "After reopening, A sees no transfer action and there was one submission and one transfer", part: "then", actor: "A",
          async run() {
            const events = await c.chain.getContractEvents({
              address: token.contract as Hex, abi: erc721Abi, eventName: "Transfer", args: { tokenId: BigInt(token.tokenId) },
              fromBlock: start, toBlock: "latest", strict: true,
            });
            const submissions = c.a.wallet.submissions - before;
            const counts = `${submissions} wallet submissions and ${events.length} transfers of this token`;
            if (submissions !== 1 || events.length !== 1) throw new Error(counts);
            const { from, to } = events[0]!.args;
            if (lower(from) !== lower(c.a.address) || lower(to) !== lower(c.b.address)) throw new Error("The transfer was not from A to B");
            if (await c.a.page.getByTestId("owner-transfer").isVisible()) throw new Error("A is offered another transfer. " + counts);
            return counts;
          },
        },
      ];
    },
  }, GAS),
]);

/** What Settings says when it lists no permission, whether or not it could check them all. */
const LISTS_NONE = /Nothing is on for your MANA|We couldn't check all your permissions/;
/** The permissions the Settings page lists, once it has read them all. */
const listed = async (c: Context, x: Person, count: number) => {
  await x.page.goto(`${c.sites}/shop/settings`);
  const rows = x.page.getByTestId("authorization");
  await (count ? rows.nth(count - 1) : x.page.getByText(LISTS_NONE).first()).waitFor({ timeout: PAGE_MS });
  await x.page.waitForTimeout(3000);
  // A page that couldn't check says nothing of what is on.
  if (!count && !(await rows.count()) && (await x.page.getByText(/We couldn't check all your permissions/).count())) throw new Error("the page lists no permission, and says that it couldn't check them all");
  return rows;
};
const linksOf = (row: Locator) => row.getByRole("link").evaluateAll((all) => all.map((a) => (a as HTMLAnchorElement).href.toLowerCase()));
const offs = (c: Context) => [stopsMana(STORE), stopsMana(MARKETPLACE), letsSell(c.item.contract, false)];
const SETTINGS = variants("UC-21", "See and turn off permissions", [
  {
    v: "a", title: "a wallet account, on Polygon", roles: { a: "turns them off" }, sends: "alone",
    steps: (c) => [
      ...(c.gas ? [{
        name: "A has given the Shop three permissions", part: "given",
        actor: "Chain",
        async run() {
          await permitOnly(c, c.a, [{ what: "MANA", for: STORE }, { what: "MANA", for: MARKETPLACE }, { what: "items", for: MARKETPLACE }]);
          return (await givenBy(c, c.a)).join("; ");
        },
      } satisfies Step] : []),
      {
        name: "A turns off each permission in Settings, and none is left on", part: "when",
        actor: "A",
        stops: (asked) => either(...offs(c))(asked),
        asks: inAnyOrder(...offs(c)),
        async run(s) {
          const { told, stuck } = await turnOff(c, s, c.a);
          if (stuck.length) s.note(`Until a reload, the page went on showing as on: ${stuck.join("; ")}`);
          return told;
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
        const on = await permissionsOn(c.chain, x.address, c.item.contract as Hex);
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
  onlyForReal(waits("c", "the selling permission is off, with a token on sale", "a pass that spends gas: the site itself says whether such a listing can be bought, so a staged one would prove nothing", "B has a token on sale, and turned off the permission to sell that collection", "A opens the purchase", "The Shop says that it can't be bought, before any payment", { a: buys }), (c) => {
    let token!: Token;
    return [
      holds(c, c.b, (t) => (token = t)),
      ...onSale(c, c.b, () => token, c.price),
      sellPermission(c, c.b, false),
      allowsMarketplace(c, c.a, true),
      {
        name: "A tries to buy it, and is told that it can't before any payment", part: "then",
        actor: "A",
        async run(s) {
          const { page } = c.a;
          await page.goto(tokenUrl(c.sites, token));
          await page.getByTestId("detail-not-for-sale").or(buyButton(page)).first().waitFor({ timeout: PAGE_MS });
          if (!(await buyButton(page).isVisible())) return "Its page doesn't offer it any more";
          await s.shot("the token's page");
          await buyButton(page).click();
          // While the dialog checks the listing, Buy shows as loading.
          const buy = page.locator('[data-testid="buy-modal-buy"]:not([disabled]):not([aria-disabled="true"])');
          const stopped = page.getByTestId("seller-permission");
          await appears(page, s, buy.or(stopped).or(page.getByTestId("buy-error")).first());
          const refused = /no longer available|isn't (on|for) sale|isn't selling|can't be bought|unavailable/i;
          if (await stopped.isVisible()) {
            if (await page.getByTestId("buy-modal-buy").isVisible()) throw new Error("the dialog says why it can't be bought, and still offers Buy");
            return mustSay(await text(page, "seller-permission"), refused);
          }
          if (await buy.isVisible()) {
            await s.shot("the purchase, before Buy");
            await buy.click();
          }
          return mustSay(await errorSaid(c.a, s), refused);
        },
      },
      { ...sellPermission(c, c.b, true), name: "B lets the marketplace sell them again", part: "when" },
      {
        name: "A can buy it again, with no new listing", part: "then",
        actor: "A",
        async run(s) {
          const { page } = c.a;
          await page.goto(tokenUrl(c.sites, token));
          await buyButton(page).waitFor({ timeout: PAGE_MS });
          await buyButton(page).click();
          await appears(page, s, page.locator('[data-testid="buy-modal-buy"]:not([disabled]):not([aria-disabled="true"])'));
          if (await page.getByTestId("seller-permission").isVisible()) throw new Error("the dialog still says that it can't be bought");
          if (c.b.wallet.signed.length !== 1) throw new Error(`B signed ${c.b.wallet.signed.length} listings, not one`);
          return "The purchase offers Buy";
        },
      },
    ];
  }),
  {
    v: "d", title: "A rejects it in the wallet", roles: { a: "changes its mind" },
    steps(c) {
      let wanted!: Stops;
      return [
        {
          name: "A presses Turn off, and rejects it in the wallet", part: "when",
          actor: "A",
          asks: [(asked) => wanted(asked)],
          async run(s) {
            const on = (await givenBy(c, c.a)).length;
            if (!on) throw new Error("A has no permission on to turn off");
            const row = (await listed(c, c.a, on)).first();
            const button = row.getByRole("button", { name: /^Turn off / });
            // What its row says is what the wallet has to be asked about.
            const links = (await linksOf(row)).join(" ");
            const of = [STORE, MARKETPLACE].find((contract) => links.includes(contract));
            if (!of) throw new Error("the first row links to no contract of the Shop");
            wanted = (await button.getAttribute("aria-label"))!.includes("MANA") ? stopsMana(of) : letsSell(c.item.contract, false, of);
            c.a.wallet.refuses = true;
            await button.click();
            const told = row.getByRole("alert");
            await appears(c.a.page, s, told);
            return mustSay((await told.innerText()).replace(/\s+/g, " "), /still on/);
          },
        },
      ];
    },
  },
  {
    v: "e", title: "nothing is on", roles: { a: "opens Settings" }, newcomer: true, blocked: "the site's list of sales, which is turned off there: without it Settings can't tell whether it has them all",
    steps: (c) => [
      {
        name: "A new account opens Settings, which lists no permission", part: "when",
        actor: "A",
        async run() {
          await c.a.page.goto(`${c.sites}/shop/settings`);
          const told = c.a.page.getByText(LISTS_NONE);
          await told.first().waitFor({ timeout: PAGE_MS });
          const rows = await c.a.page.getByTestId("authorization").count();
          if (rows) throw new Error(`it lists ${rows}`);
          return `The page says “${(await told.first().innerText()).replace(/\s+/g, " ").replace(/ TRY AGAIN$/i, "")}”`;
        },
      },
      later("The page says that nothing is on", "then", "A"),
    ],
  },
  {
    v: "f", title: "an email account, on Polygon", roles: { a: "turns one off with an email account" }, email: true,
    staged: "Staged: the permission, which the email account never gave. Only this run's window sees it.",
    steps: (c) => [
      { name: "A lets the Collection Store spend its MANA", part: "given", actor: "Staged", run: () => seesAllowance(c.a, STORE, parseEther(c.price), AMOY) },
      {
        name: "A turns it off in Settings, with no gas", part: "when",
        actor: "A",
        stops: (asked) => stopsMana(STORE)(asked),
        async run(s) {
          const row = (await listed(c, c.a, 1)).first();
          await s.shot("the permission that is on");
          await row.getByRole("button", { name: /^Turn off / }).click();
          await s.wait("the page to show it as off", async () => ((await row.count()) ? undefined : true), CHAIN_MS);
        },
      },
    ],
  },
  {
    v: "g", title: "a wallet account, on Ethereum", roles: { a: "turns it off" }, on: SEPOLIA, sends: "both",
    staged: "Staged: the permission. A real one costs gas, so only this run's window sees it.",
    steps: (c) => [
      c.gas ? allowsMarketplace(c, c.a, true, SEPOLIA) : { name: "A lets the marketplace spend its MANA there", part: "given", actor: "Staged", run: () => seesAllowance(c.a, SEPOLIA.marketplace, parseEther(c.price), SEPOLIA) },
      {
        name: "A turns it off in Settings, and pays the fee", part: "when",
        actor: "A",
        stops: (asked) => stopsMana(SEPOLIA.marketplace, SEPOLIA)(asked),
        async run(s) {
          await c.a.page.goto(`${c.sites}/shop/settings`);
          // The permission to move its LANDs links to the same contract.
          const row = c.a.page.getByTestId("authorization").filter({ has: c.a.page.locator(`a[href*="${SEPOLIA.marketplace.toLowerCase()}" i]`) }).filter({ has: c.a.page.getByRole("button", { name: /^Turn off .*MANA/ }) }).first();
          await row.waitFor({ timeout: PAGE_MS });
          await s.shot("the permissions that are on");
          await row.getByRole("button", { name: /^Turn off / }).click();
          await s.wait("the page to show it as off", async () => {
            if (await row.getByRole("alert").count()) throw new Error((await row.getByRole("alert").first().innerText()).replace(/\s+/g, " "));
            return (await row.count()) ? undefined : true;
          }, CHAIN_MS);
        },
      },
      {
        name: "It is off on chain", part: "then",
        actor: "Chain",
        async run(s) {
          // A node behind the receipt still gives what it was.
          await s.wait("the permission to be off", async () => ((await c.chain.readContract({ address: SEPOLIA.mana, abi: erc20Abi, functionName: "allowance", args: [c.a.address, SEPOLIA.marketplace] })) ? undefined : true), CHAIN_MS);
        },
      },
    ],
  },
  {
    v: "h", title: "an email account, on Ethereum", roles: { a: "opens Settings with an email account" }, email: true, on: SEPOLIA,
    note: "Staged: the permission, which the email account never gave. Only this run's window sees it.",
    steps: (c) => [
      { name: "A lets the marketplace spend its MANA there", part: "given", actor: "Staged", run: () => seesAllowance(c.a, SEPOLIA.marketplace, parseEther(c.price), SEPOLIA) },
      {
        name: "Settings lists it, says that it can't be turned off there, and has no button to", part: "then",
        actor: "A",
        async run(s) {
          const row = (await listed(c, c.a, 1)).first();
          await s.shot("the permission that is on");
          if (await row.getByRole("button", { name: /^Turn off / }).count()) throw new Error("the page offers to turn it off");
          return mustSay((await row.innerText()).replace(/\s+/g, " "), /An email account can['’]t turn this off here/);
        },
      },
    ],
  },
]);

export const TRADES: readonly Scenario[] = [...RESALE, ...DEAD, ...SELL, ...EDIT, ...OFFER, ...CANCEL, ...ACCEPT, ...REFUSED, ...TRANSFER, ...SETTINGS];
