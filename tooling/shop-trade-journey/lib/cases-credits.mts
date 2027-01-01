// The catalogue's purchases with Credits: a new item, alone or with MANA for the rest. The cart takes its own from here.
import { EMAIL_CANCELLED } from "./email-cancelled.mts";
import { matchedMint } from "./actor.mts";
import { asCreator, FOR_DISCOUNTS } from "./creator.mts";
import { buysDiscounted } from "./creator-credits.mts";
import { copyPage } from "./watch.mts";
import { formatEther, parseEther } from "viem";
import { byEmail, mustSay, needsGas, owned, seesFunds, seesPermission, variants } from "./case.mts";
import { mintsAfter } from "./chain.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { centsOf, creditsOf, creditsOff, endOf, heldOrSpent, purchasesOf, released, settledOrBack, SPLIT_OFF, splitOff, startsFrom, type Cents } from "./credits.mts";
import { Waiting, type Stops } from "./evidence.mts";
import { buyOne, CREATOR_NOTICE, creditsDown, hasCredits, PAGE_MS, purchase, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { appears, buyButton, choosesToPayFee, figure, followPurchase, itemUrl, payButton, priceIn, reviewItem, text, type Token } from "./shop.mts";
import { fakeCredits, fakeRelay, holdsOnce, seesCredits, watchMana } from "./stage.mts";
import { buysWithCredits, whenRelayIsDown } from "./stops.mts";

export const STAGED_CREDIT = "Staged: the site's answer when the page asks it for the Credits, so none are held.";
export const STAGED_CREDITS = "Staged: how many Credits the email account has, whatever it has. Only this run's window sees them.";
/** The page shows it to have this many, in a run that sends nothing. `grows`: and what it buys afterwards. */
export const holdsCredits = (c: Context, x: Person, credits: number, grows = false): Step => ({
  name: `${x.name} has ${credits} Credits`, part: "given",
  actor: "Staged",
  async run() {
    if (!x.wallet.holds) throw new Error("what an account has is staged only in a run that sends nothing");
    await seesCredits(x, credits, grows);
  },
});
/** A run that sends nothing asks the site for no Credits either: its page gets made-up ones. */
export const asksForCredits = async (c: Context, x: Person): Promise<void> => void (c.gas || (await fakeCredits(x, parseEther(c.price))));

const one = "buys the item";
const pays = (c: Context, shown: () => number) => (gas: boolean): Stops => buysWithCredits(c.a.address, [{ item: c.item, price: c.price }], shown, { gas });
/** A buys an item with Credits, which `has` says it has. */
const buys = (c: Context, has: (got: (credits: number) => void) => Step, relayIsDown = false): Step[] => {
  let [had, price] = [NaN, NaN];
  let token!: Token;
  const paid = pays(c, () => price);
  return [
    has((credits) => (had = credits)),
    {
      name: `A buys the item with Credits${relayIsDown ? ", the relay refuses, and A chooses to pay the fee" : ""}`, part: "when",
      actor: "A",
      stops: paid(relayIsDown),
      asks: relayIsDown ? whenRelayIsDown(paid) : [paid(false)],
      async run(s) {
        await asksForCredits(c, c.a);
        if (relayIsDown) await fakeRelay(c.a, "refuses");
        const bought = await buyOne(c, s, "credits", relayIsDown ? (buy) => choosesToPayFee(c.a.page, s, () => c.a.wallet.sent.length, buy) : undefined, undefined, undefined, (amount) => (price = priceIn(amount)));
        token = bought.token;
        return bought.detail;
      },
    },
    copyPage(c, c.a, () => token),
    creditsDown(c, c.a, () => had, () => price),
    owned(c, c.a, () => token),
  ];
};
/** A site holds a purchase's Credits for five minutes, and gives them back at its next look. */
const HELD_MS = 10 * 60_000;
const opensPurchase = async (c: Context, x: Person, s: Parameters<Step["run"]>[0], shows: string): Promise<void> => {
  await x.page.goto(itemUrl(c.sites, c.item));
  await buyButton(x.page).click({ timeout: PAGE_MS });
  await appears(x.page, s, x.page.getByTestId(shows));
};
/** Which of the two ways to pay come ticked. */
const ticked = async (x: Person): Promise<string> => {
  const on = await Promise.all((["credits", "mana"] as const).map(async (way) => ((await x.page.getByTestId(`pay-with-${way}`).isChecked()) ? [way] : [])));
  return on.flat().join(" and ") || "neither";
};

export const WITH_CREDITS = variants("UC-02", "Buy a new item with Credits", [
  { v: "a", title: "a wallet account", roles: { a: one }, missing: CREATOR_NOTICE, sends: "alone", staged: STAGED_CREDIT, pending: creditsOff, steps: (c) => buys(c, (got) => hasCredits(c, c.a, got)) },
  {
    v: "b", title: "an email account", roles: { a: `${one} with an email account` }, email: true, missing: CREATOR_NOTICE, staged: `${STAGED_CREDITS} ${STAGED_CREDIT}`,
    steps: (c) => buys(c, () => holdsCredits(c, c.a, 100)),
  },
  {
    v: "c", title: "with both Credits and MANA, Credits come ticked", roles: { a: one }, pending: creditsOff, note: "Staged: A's MANA, enough for the item.",
    steps: (c) => [
      hasCredits(c, c.a),
      seesFunds(c, c.a, String(2 * Number(c.price))),
      {
        name: "A opens the purchase, and Credits come ticked", part: "when",
        actor: "A",
        async run(s) {
          await opensPurchase(c, c.a, s, "pay-with-mana");
          await payButton(c.a.page).waitFor({ timeout: PAGE_MS });
          await s.shot("the two ways to pay");
          if ((await ticked(c.a)) !== "credits") throw new Error(`what comes ticked is ${await ticked(c.a)}`);
        },
      },
      {
        name: "A changes to MANA, and can buy with it", part: "then",
        actor: "A",
        async run() {
          await c.a.page.getByTestId("pay-with-mana").click();
          if ((await ticked(c.a)) !== "mana") throw new Error(`what is ticked then is ${await ticked(c.a)}`);
          await payButton(c.a.page).waitFor({ timeout: PAGE_MS });
        },
      },
    ],
  },
  needsGas({
    v: "d", title: "A leaves after signing, and the Credits are on hold", roles: { a: one }, missing: CREATOR_NOTICE, sends: "alone", pending: creditsOff,
    steps(c) {
      let [had, price] = [NaN, NaN];
      let salt: string;
      let since: bigint, beforePost: number;
      let before: Cents;
      const now = () => centsOf(c.a.key, c.a.address, c.sites);
      const credits = () => creditsOf(c.a.key, c.a.address, c.sites);
      return [
        hasCredits(c, c.a),
        {
          name: "A signs the purchase, and leaves the page before an answer comes", part: "when",
          actor: "A",
          asks: [pays(c, () => price)(false)],
          async run(s) {
            ({ before, had } = await s.wait("no Credits of A's to be on hold", () => startsFrom(now, credits), HELD_MS));
            since = await c.chain.getBlockNumber();
            price = priceIn(await reviewItem(c.a.page, c.sites, c.item, "credits", s));
            beforePost = c.a.relayed.length;
            const sent = c.a.page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/transactions"), { timeout: 2 * PAGE_MS });
            await Promise.all([sent, payButton(c.a.page).click({ timeout: PAGE_MS })]);
            // The wallet signed for no other: this is the purchase to follow.
            salt = (await c.a.wallet.credits[0])!.salt;
            await c.a.page.goto(`${c.sites}/shop`);
            await s.shot("the Shop, right after leaving");
            const after = await now();
            const ended = !after.held && endOf(await purchasesOf(c.a.key, c.a.address, c.sites), salt)?.every((p) => p.status === "SETTLED");
            return heldOrSpent(before, after, price, !!ended);
          },
        },
        {
          name: "The Credits are spent and A has the item, or they are back and it doesn't", part: "then",
          actor: "A",
          async run(s) {
            const end = await s.wait("the site to know how it ended", async () => endOf(await purchasesOf(c.a.key, c.a.address, c.sites), salt), HELD_MS);
            // From the chain: the site names no transaction for a purchase whose Credits it gave back.
            const minted = async () => (await mintsAfter(c.chain, c.item.contract, c.a.address, since)).filter((t) => t.itemId === c.item.itemId);
            const got = end[0]!.status === "SETTLED" ? await s.wait("the item to be A's on the chain too", async () => ((await minted()).length ? minted() : undefined), PAGE_MS) : await minted();
            const how = settledOrBack(end, c.item, got, { had, left: await credits(), price });
            if (got[0]) {
              await matchedMint(c.a, beforePost, got[0].hash);
              s.sent(got[0].hash, "the relay, for A");
            }
            await s.wait("nothing of it to be on hold", async () => released(before, await now(), price, end[0]!.status === "SETTLED") || undefined, PAGE_MS);
            return `${how}. Nothing of it is on hold`;
          },
        },
      ];
    },
  }, "a pass that spends gas: this case follows Credits on hold through a purchase that is really signed"),
  {
    v: "e", title: "the relay refuses, so the buyer chooses to pay the fee", roles: { a: one }, missing: CREATOR_NOTICE, sends: "alone", pending: creditsOff,
    note: "Staged: the relay's answer. The site's own relay is never asked.", staged: STAGED_CREDIT,
    steps: (c) => buys(c, (got) => hasCredits(c, c.a, got), true),
  },
  {
    v: "f", title: "with a creator's discount", roles: { a: "sells the item, with a discount", b: "buys it" }, ...asCreator(FOR_DISCOUNTS!),
    pending: async (sites, run) => await creditsOff(sites) ?? await asCreator(FOR_DISCOUNTS!).pending!(sites, run),
    steps: buysDiscounted,
  },
  byEmail("g", "a social account", "a social account the tests can use", ["A signs in with Google", "A buys the item with Credits", "A owns it, and its Credits went down by the price"]),
  {
    v: "h", title: "a web2 account with no MANA", email: true, roles: { a: "reviews a purchase with an email account" },
    note: "The browser sees a funded Credits balance. The MANA read returns zero, then an error.",
    steps(c) {
      const review = (unread: boolean): Step => ({
        name: unread ? "With an unreadable MANA balance, A can still use Credits without a wallet prompt"
          : "With zero MANA, A sees Credits and no wallet prompt",
        part: unread ? "then" : "when", actor: "A", onFailure: "goes on",
        async run(s) {
          const { page } = c.a;
          let reads = 0;
          const restore = await watchMana(c.a, 0n, async () => { reads++; return unread ? "error" : "balance"; });
          try {
            await page.goto(itemUrl(c.sites, c.item));
            await appears(page, s, buyButton(page));
            const main = page.getByRole("main").first();
            await appears(page, s, main.locator(".shop-price__credits").first());
            const prompt = /\b(wallet|metamask|walletconnect|coinbase|rabby)\b/i;
            const check = (words: string) => {
              const line = words.split("\n").find((line) => prompt.test(line));
              if (line) throw new Error(`The account sees “${line.trim()}”`);
            };
            check(await main.innerText());
            await buyButton(page).click();
            const dialog = page.getByRole("dialog");
            const cost = dialog.getByTestId("buy-modal-asset").locator(".shop-price__credits");
            await appears(page, s, cost);
            await appears(page, s, payButton(page));
            await s.wait("the account's MANA read", async () => reads || undefined, PAGE_MS);
            const mana = page.getByTestId("pay-with-mana");
            if (await mana.waitFor({ timeout: 3000 }).then(() => true, () => false)) throw new Error("The purchase offers MANA");
            check(await dialog.innerText());
            if (!await payButton(page).isVisible() || !await cost.isVisible()) throw new Error("A cannot buy with Credits");
            await s.shot(unread ? "Credits after the balance read failed" : "Credits with zero MANA");
            return `${(await cost.innerText()).trim()} Credits`;
          } finally { await restore(); }
        },
      });
      return [holdsCredits(c, c.a, 100000), review(false), review(true)];
    },
  },
  EMAIL_CANCELLED,
  {
    v: "j", title: "A says no in the wallet, and the Credits come back", roles: { a: one }, pending: creditsOff,
    note: "Nothing is paid. The site really puts the Credits on hold, for about five minutes.",
    steps(c) {
      let price = NaN;
      let before: Cents;
      let heldAt = 0;
      const now = () => centsOf(c.a.key, c.a.address, c.sites);
      const notice = () => c.a.page.getByTestId("credits-on-hold");
      return [
        hasCredits(c, c.a),
        {
          name: "A presses Buy and says no in the wallet. The Shop says that the Credits are on hold and come back", part: "when", actor: "A",
          asks: [pays(c, () => price)(false)],
          async run(s) {
            if (c.gas) throw new Error("This case needs a wallet that signs nothing");
            ({ before } = await s.wait("no Credits of A's to be on hold", () => startsFrom(now, () => creditsOf(c.a.key, c.a.address, c.sites)), HELD_MS));
            price = priceIn(await reviewItem(c.a.page, c.sites, c.item, "credits", s));
            if (!(price > 0 && price <= 5)) throw new Waiting("an item of at most 5 Credits");
            const reached = await holdsOnce(c.a, c.sites, c.item, () => price);
            c.a.wallet.refuses = true;
            await payButton(c.a.page).click({ timeout: PAGE_MS });
            await appears(c.a.page, s, notice());
            if (reached() !== 1) throw new Error(`the site was asked ${reached()} times for the Credits`);
            heldAt = Date.now();
            await s.shot("what the Shop says after the no");
            const said = (await notice().innerText()).replace(/\s+/g, " ").trim();
            mustSay(said, new RegExp(`^${price.toLocaleString("en-US")} of your Credits (is|are) on hold from a purchase that didn't finish`));
            return `“${said}” ${heldOrSpent(before, await now(), price, false)}`;
          },
        },
        {
          name: "The Credits come back, and the notice goes away without reloading", part: "then", actor: "A",
          async run(s) {
            await s.wait("the site to give the Credits back", async () => released(before, await now(), price, false) || undefined, HELD_MS);
            const back = Date.now();
            await s.wait("the notice to go away", async () => await notice().count() ? undefined : true, 2 * 60_000);
            await s.shot("the same window, once the Credits are back");
            return `Back ${Math.round((back - heldAt) / 1000)} s after the notice, which went away ${Math.round((Date.now() - back) / 1000)} s later`;
          },
        },
      ];
    },
  },
]);

/** A has a part of the price, which only shows what these cases are about when that isn't all of it. */
const hasOneCredit = (c: Context, got: (price: number) => void = () => {}): Step => ({
  ...holdsCredits(c, c.a, 1),
  async run(s) {
    await seesCredits(c.a, 1);
    await c.a.page.goto(itemUrl(c.sites, c.item));
    const { price } = await s.wait("the item's price", async () => {
      const price = figure(await text(c.a.page, "item-price"));
      return price ? { price } : undefined;
    }, PAGE_MS);
    if (price < 2) throw new Waiting("an item that costs two Credits or more");
    got(price);
    return `The item costs ${price} Credits`;
  },
});
export const WITH_BOTH: readonly Scenario[] = variants("UC-03", "Pay with Credits and MANA together", [
  {
    v: "a", title: "a wallet account", roles: { a: one }, missing: CREATOR_NOTICE, pending: splitOff, staged: `Staged: A's Credits, fewer than it has, its MANA, and its permission to spend it. ${STAGED_CREDIT}`,
    steps(c) {
      let mana!: string;
      let token!: Token;
      return [
        hasOneCredit(c),
        seesFunds(c, c.a, String(2 * Number(c.price))),
        // Without it the page asks for the permission first, and a run that sends nothing would end there, before the payment.
        seesPermission(c, c.a, AMOY_CREDITS_MANAGER, "the Credits manager"),
        {
          name: "A opens the purchase, where both come ticked", part: "when",
          actor: "A",
          async run(s) {
            await opensPurchase(c, c.a, s, "pay-with-mana");
            if ((await c.a.page.getByTestId("pay-with-credits").getAttribute("aria-disabled")) === "true") throw new Error("the switch is on, and Credits can't be ticked");
            await payButton(c.a.page).waitFor({ timeout: PAGE_MS });
            await s.shot("each one's part");
            if ((await ticked(c.a)) !== "credits and mana") throw new Error(`what comes ticked is ${await ticked(c.a)}`);
            const credits = figure(await text(c.a.page, "pay-with-credits-amount"));
            mana = String(figure(await text(c.a.page, "pay-with-mana-amount")));
            if (credits !== 1 || !(Number(mana) < Number(c.price))) throw new Error(`the parts are ${credits} Credits and ${mana} MANA, of a price of ${c.price} MANA`);
            return `${credits} Credit and ${mana} MANA`;
          },
        },
        {
          name: "A pays with all its Credits, and the rest in MANA", part: "when",
          actor: "A",
          stops: (asked) => buysWithCredits(c.a.address, [{ item: c.item, price: c.price }], () => 1, { mana })(asked),
          async run(s) {
            await asksForCredits(c, c.a);
            // From the dialog that is open: another one would be left with a single way to pay.
            const bought = await purchase(c, s, 1, async () => {
              await payButton(c.a.page).click({ timeout: PAGE_MS });
              await followPurchase(c.a.page, s);
            });
            if (!bought.spent || bought.spent > parseEther(mana)) throw new Error(`A paid ${formatEther(bought.spent)} MANA, and its part was ${mana}`);
            token = bought.minted[0]!;
            return `Paid 1 Credit and ${formatEther(bought.spent)} MANA`;
          },
        },
        copyPage(c, c.a, () => token),
        owned(c, c.a, () => token),
      ];
    },
  },
  {
    v: "b", title: "together they don't cover the price", roles: { a: one }, pending: splitOff, note: "Staged: A's Credits and MANA, fewer than it has.",
    steps(c) {
      let price = NaN;
      return [
        hasOneCredit(c, (p) => (price = p)),
        seesFunds(c, c.a, "0.01"),
        { name: "A opens the purchase", part: "when", actor: "A", run: (s) => opensPurchase(c, c.a, s, "buy-modal-insufficient") },
        {
          name: "The Shop says how many Credits are missing, and doesn't let A buy", part: "then",
          actor: "A",
          async run() {
            if (await payButton(c.a.page).count()) throw new Error("the dialog lets A buy");
            return mustSay(await text(c.a.page, "buy-modal-insufficient"), new RegExp(`need to buy ${(price - 1).toLocaleString("en-US")} Credits`));
          },
        },
      ];
    },
  },
  byEmail("c", "an email account isn't offered it", SPLIT_OFF, ["A signs in with the code from the email", "A opens the purchase", "The two can't be ticked together"]),
]);
