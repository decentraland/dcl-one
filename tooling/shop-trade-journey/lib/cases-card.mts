// The catalogue's cases that pay for Credits by card: a pack on its own, and one that a purchase was short of. No card is
// charged (lib/card.mts), so a run that sends nothing goes through them whole, up to the purchase that the Credits pay for.
import type { Locator } from "playwright-core";
import { atCardPage, leavesCardPage, noReceipts, ordersPacks, paysByCard } from "./card.mts";
import { mustSay, owned, type Variant } from "./case.mts";
import { packsOf, takesCards } from "./credits.mts";
import { asksForCredits, holdsCredits, STAGED_CREDIT, STAGED_CREDITS } from "./cases-credits.mts";
import { Waiting, type Stops, type StepTools } from "./evidence.mts";
import { CREATOR_NOTICE, inMyItems, PAGE_MS, purchase, type Context, type Step } from "./scenarios.mts";
import { appears, buyButton, figure, followPurchase, itemUrl, payButton, text, type Item, type Token } from "./shop.mts";
import { restage } from "./stage.mts";
import { buysWithCredits } from "./stops.mts";

const CARDS_OFF = "the switch that lets the site take cards, which is off there";
/** The cases about paused cards say nothing of a site that takes them. */
export const cardsPaused = (c: Context): Step => ({
  name: "The site has its cards paused", part: "given",
  actor: "A",
  async run() {
    if (await takesCards(c.a.key, c.a.address, c.sites)) throw new Waiting("the switch that pauses cards: the site takes them today");
  },
});
/** A pack that one run buys for it shows in the page of another. */
const ITS_CREDITS = "the Credits of the email account";
/** The Shop asks for a pack's Credits for a minute once it is back from the card page, and then says that they are on their way. */
const POLLED_MS = 90_000;
const GRANT_MS = 3 * 60_000;
const NEW = "a new account, with no Credits and no MANA";
const TESTED = "The card is one that Stripe publishes for tests, on its own page in test mode: nothing is charged. That page isn't pictured, since it shows the address of the receipts.";

const balance = async (c: Context) => figure(await text(c.a.page, "navbar-credits"));
/** Waits for what a page offers to buy, and ends the run where the site takes no cards. */
async function offered(c: Context, s: StepTools, what: Locator, closed: string): Promise<void> {
  const off = c.a.page.getByTestId(closed);
  await appears(c.a.page, s, what.or(off).first());
  if (!(await off.isVisible())) return;
  // The site says so itself to whoever can ask it.
  if (!c.a.mail && (await takesCards(c.a.key, c.a.address, c.sites))) throw new Error("the page says that cards are paused, and the site takes them");
  throw new Waiting(CARDS_OFF);
}

/** `x` orders the smallest pack on Buy Credits, and gets to Stripe's page. */
const ordersPack = (c: Context, got: (had: number, pack: number) => void): Step => ({
  name: "A picks the smallest pack of Credits, and gets to the card page", part: "when",
  actor: "A",
  async run(s) {
    await ordersPacks(c.a, c.sites);
    await c.a.page.goto(`${c.sites}/shop/credits`);
    const pack = c.a.page.getByRole("group", { name: "Credits packs" }).getByRole("button", { name: /^Buy \d/ }).first();
    await offered(c, s, pack, "credits-card-closed");
    await s.shot("the packs of Credits");
    const credits = figure((await pack.getAttribute("aria-label")) ?? "");
    got(await balance(c), credits);
    await pack.click();
    await atCardPage(c.a, s);
    return `${credits} Credits`;
  },
});
/** What Activity says of the latest pack that A ordered. The page writes it in capitals. */
const inActivity = (c: Context, says: RegExp, orders?: number): Step => ({
  name: `Activity lists the pack as ${says.source.toLowerCase()}`, part: "then",
  actor: "A",
  async run(s) {
    await c.a.page.goto(`${c.sites}/shop/activity`);
    const cards = c.a.page.getByTestId("credit-order");
    await appears(c.a.page, s, cards.first());
    const said = mustSay((await cards.first().innerText()).replace(/\s+/g, " "), says);
    if (orders !== undefined && (await cards.count()) !== orders) throw new Error(`it lists ${await cards.count()} packs, not ${orders}`);
    return said;
  },
});
/** The site keeps an order that was left, and Activity leaves it out on purpose. */
const notInActivity = (c: Context): Step => ({
  name: "The site has the pack as abandoned, and Activity doesn't list it", part: "then",
  actor: "A",
  async run(s) {
    // The page says that it was cancelled before the site has asked Stripe and written it down.
    await s.wait("the site to have the pack as abandoned", async () => {
      const packs = await packsOf(c.a.key, c.a.address, c.sites);
      if (packs.join() === "abandoned") return true;
      if (packs.join() !== "initiated") throw new Error(`the site has its packs as: ${packs.join(", ") || "none"}`);
    }, PAGE_MS);
    const { page } = c.a;
    // Another of its lists may fail, and then it says so: what counts here is that it read the packs.
    const read = page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname.endsWith("/credit-orders") && r.ok(), { timeout: PAGE_MS });
    const [got] = await Promise.all([read, page.goto(`${c.sites}/shop/activity`)]);
    const { orders } = (await got.json()) as { orders: { status: string }[] };
    if (orders.map((o) => o.status).join() !== "abandoned") throw new Error("Activity wasn't told of the abandoned pack");
    const listed = page.getByTestId("credit-order");
    // What it says once it has read all that it lists, or as much as it can.
    await appears(page, s, listed.or(page.locator('[data-testid^="activity-empty-"], [data-testid="activity-error"], [data-testid="activity-partial"]')).first());
    if (await listed.count()) throw new Error("Activity lists it");
    return "The site: abandoned. Activity: no pack";
  },
});
/**
 * Waits for what the Shop does with the Credits once they are there. `late`: it stopped asking for them first. It is over
 * when the Shop says that something went wrong, with its words.
 */
async function granted(c: Context, s: StepTools, what: Locator): Promise<{ late: string | undefined }> {
  const { page } = c.a;
  const [pending, error] = [page.getByTestId("credits-pending"), page.getByTestId("credits-error")];
  await appears(page, s, what.or(pending).or(error).first(), POLLED_MS);
  const words = async (at: Locator) => (await at.innerText()).replace(/\s+/g, " ");
  if (await error.isVisible()) throw new Error(`the Shop says “${await words(error)}”`);
  return { late: (await pending.isVisible()) ? await words(pending) : undefined };
}
const arrives = (c: Context, had: () => number, pack: () => number): Step => ({
  name: "The Credits arrive", part: "then",
  actor: "A",
  async run(s) {
    const { late } = await granted(c, s, c.a.page.getByTestId("credits-success"));
    if (late) s.note(`The Shop stopped waiting for them, and said “${late}”`);
    await s.wait("the top bar to show them", async () => {
      // A page that gave up asks no more by itself.
      if (late) await c.a.page.goto(`${c.sites}/shop/credits`);
      return (await balance(c)) === had() + pack() ? true : undefined;
    }, late ? GRANT_MS : PAGE_MS);
    return `From ${had()} to ${had() + pack()}${late ? ", after the Shop had stopped waiting for them" : ""}`;
  },
});
/** The Shop goes back to what the pack was for, which it does only if the Credits are there while it asks for them. */
async function goesBack(c: Context, s: StepTools, what: Locator): Promise<void> {
  const { late } = await granted(c, s, what);
  if (late) throw new Error(`the Shop stopped waiting for the Credits, so the purchase doesn't go on by itself: “${late}”`);
}
/** A second grant of the same pack would show in a page that loads later. */
const onlyOnce = (c: Context, had: () => number, pack: () => number): Step => ({
  name: "A has the Credits of one pack, and no more", part: "then",
  actor: "A",
  async run(s) {
    await c.a.page.goto(`${c.sites}/shop/credits`);
    let has = NaN;
    await s.wait("the top bar to show one pack more", async () => ((has = await balance(c)) === had() + pack() ? true : undefined), PAGE_MS).catch(() => {
      throw new Error(`A had ${had()} Credits and bought ${pack()}, and has ${has}`);
    });
    return `${has} Credits`;
  },
});
const nothingBought = (c: Context, had: () => number): Step => ({
  name: "The Shop says that nothing was charged, and A has the same Credits", part: "then",
  actor: "A",
  async run() {
    const said = c.a.page.getByText(/Payment canceled/).first();
    await said.waitFor({ timeout: PAGE_MS });
    if ((await balance(c)) !== had()) throw new Error(`A's Credits went from ${had()} to ${await balance(c)}`);
    return mustSay(await said.innerText(), /no charge was made/);
  },
});
const pays = (c: Context, card: "pays" | "declined" = "pays"): Step => ({
  name: card === "pays" ? "A pays with a test card" : "A pays with a card that is declined, and is told so", part: "when", actor: "A", run: (s) => paysByCard(c.a, s, card),
});
const leaves = (c: Context): Step => ({ name: "A goes back from the card page", part: "when", actor: "A", run: () => leavesCardPage(c.a) });

const pack = (v: string, title: string, steps: (c: Context, had: () => number, bought: () => number, order: Step) => Step[], email = false): Variant => ({
  v, title, note: TESTED, unfilmed: true, pending: noReceipts, roles: { a: `buys a pack with ${email ? "an email account" : NEW}` }, ...(email ? { email: true, shares: ITS_CREDITS } : { newcomer: true }),
  steps(c) {
    let [had, bought] = [NaN, NaN];
    return steps(c, () => had, () => bought, ordersPack(c, (h, b) => ([had, bought] = [h, b])));
  },
});
export const PACK_BY_CARD: Variant[] = [
  pack("c", "a Stripe test card", (c, had, bought, order) => [order, pays(c), arrives(c, had, bought), inActivity(c, /Completed/i, 1), onlyOnce(c, had, bought)]),
  pack("d", "cancelled at the card page", (c, had, _, order) => [order, leaves(c), nothingBought(c, had), notInActivity(c)]),
  pack("e", "a card that is declined", (c, had, _, order) => [order, pays(c, "declined"), leaves(c), nothingBought(c, had)]),
  pack("f", "an email account", (c, had, bought, order) => [order, pays(c), arrives(c, had, bought), inActivity(c, /Completed/i), onlyOnce(c, had, bought)], true),
];
export const PACK_LATER: Variant = pack("g", "an order left halfway goes on from Activity", (c, had, bought, order) => [
  order,
  inActivity(c, /Unfinished/i, 1),
  {
    name: "A goes on with it, and gets to the same card page", part: "when",
    actor: "A",
    async run(s) {
      await c.a.page.getByTestId("resume-order").first().click();
      await atCardPage(c.a, s);
    },
  },
  pays(c),
  arrives(c, had, bought),
  inActivity(c, /Completed/i, 1),
  onlyOnce(c, had, bought),
]);

/** A is short of Credits for the item, and orders the pack that the Buy dialog picks for it. */
const shortOfCredits = (c: Context, got: (pack: number, price: number) => void = () => {}): Step => ({
  name: "A presses Buy now, and picks the pack that it is offered", part: "when",
  actor: "A",
  async run(s) {
    await ordersPacks(c.a, c.sites);
    await c.a.page.goto(itemUrl(c.sites, c.item));
    await buyButton(c.a.page).click({ timeout: PAGE_MS });
    return topsUp(c, s, "buy-modal", got);
  },
});
/** `got`: the Credits that the pack brings, and what the purchase costs: those that are missing and those that A has. */
async function topsUp(c: Context, s: StepTools, dialog: string, got: (pack: number, price: number) => void = () => {}): Promise<string> {
  const { page } = c.a;
  const buys = page.locator(`[data-testid="${dialog}-topup"]:not([disabled])`);
  await offered(c, s, buys, `${dialog}-card-closed`);
  const said = mustSay(await text(page, `${dialog}-insufficient`), /need to buy \d[\d,]* Credits/);
  got(figure(await text(page, "topup-total-credits")), figure(/need to buy (\d[\d,]*)/.exec(said)![1]!) + (await balance(c)));
  await s.shot("the packs that cover it");
  await buys.click({ timeout: PAGE_MS });
  await atCardPage(c.a, s);
  return said;
}
/** A pays for the pack, and what it was buying goes on with no other press, up to its signature. */
const goesOn = (c: Context, name: string, items: () => Item[], shown: () => number, done: string | undefined, got: (minted: Token[]) => void): Step => {
  const stops: Stops = (asked) => buysWithCredits(c.a.address, items().map((item) => ({ item, price: c.price })), shown)(asked);
  return {
    name, part: "when",
    actor: "A",
    stops,
    async run(s) {
      await asksForCredits(c, c.a);
      const { minted } = await purchase(c, s, items().length, async () => {
        await paysByCard(c.a, s, "pays");
        await goesBack(c, s, c.a.page.getByRole("dialog").or(c.a.page.getByTestId(done ?? "buy-modal-complete")).first());
        await followPurchase(c.a.page, s, done);
      });
      got(minted);
    },
  };
};
const starts = (c: Context, email: boolean): Step[] => (email ? [holdsCredits(c, c.a, 1, true)] : []);
/** `staged`: what a run without gas makes up, besides what an email account has. Empty for a case that ends before its Credits pay. */
const short = (v: string, title: string, steps: (c: Context) => Step[], email = false, staged = STAGED_CREDIT): Variant => ({
  v, title, note: TESTED, unfilmed: true, pending: noReceipts, missing: CREATOR_NOTICE, roles: { a: email ? "buys the item with an email account" : NEW }, ...(email || staged ? { staged: [email && STAGED_CREDITS, staged].filter(Boolean).join(" ") } : {}),
  ...(email ? { email: true, shares: ITS_CREDITS } : { newcomer: true }), steps: (c) => [...starts(c, email), ...steps(c)],
});
const itemGoesOn = (c: Context): Step[] => {
  let token!: Token;
  let price = NaN;
  return [shortOfCredits(c, (_, costs) => (price = costs)), goesOn(c, "A pays with a test card, and the purchase goes on by itself", () => [c.item], () => price, undefined, ([first]) => (token = first!)), owned(c, c.a, () => token)];
};
export const ITEM_BY_CARD: Variant[] = [
  short("b", "buys a pack with a test card, and the purchase goes on by itself", itemGoesOn),
  short("c", "cancels at the card page", (c) => [shortOfCredits(c), leaves(c), nothingBought(c, () => 0)], false, ""),
  short("d", "the price goes up meanwhile", (c) => {
    let bought = NaN;
    return [
      shortOfCredits(c, (pack) => (bought = pack)),
      { name: "The item costs more by then", part: "given", actor: "Staged", run: () => restage(c.a.page, c.item, { tenths: 12 }) },
      pays(c),
      {
        name: "The item waits for a new Buy, and says that the price changed", part: "then",
        actor: "A",
        async run(s) {
          await goesBack(c, s, c.a.page.getByTestId("price-changed"));
          await payButton(c.a.page).waitFor({ timeout: PAGE_MS });
          if ((await balance(c)) !== bought) throw new Error(`A bought ${bought} Credits, and has ${await balance(c)}`);
          return mustSay(await text(c.a.page, "price-changed"), /price .*changed/i);
        },
      },
    ];
  }, false, "Staged: the higher price of the item. Only this run's window sees it."),
  short("e", "an email account buys the pack and the item", itemGoesOn, true),
];
/** `fills`: puts the items in the cart. */
export const cartByCard = (v: string, title: string, fills: (c: Context, got: (items: Item[]) => void) => Step, email = false): Variant =>
  short(v, title, (c) => {
    let items!: Item[];
    let price = NaN;
    let minted: Token[] = [];
    return [
      fills(c, (i) => (items = i)),
      {
        name: "A presses to pay with Credits, and picks the pack that it is offered", part: "when",
        actor: "A",
        async run(s) {
          await ordersPacks(c.a, c.sites);
          await c.a.page.locator('[data-testid="pay-with-credits-topup"]:not([disabled])').click({ timeout: PAGE_MS });
          return topsUp(c, s, "cart-checkout", (_, costs) => (price = costs));
        },
      },
      goesOn(c, "A pays with a test card, and the cart is paid by itself", () => items, () => price, "success-done", (m) => (minted = m)),
      { name: "A sees them in My items", part: "then", actor: "A", run: (s) => inMyItems(c, s, c.a, minted) },
    ];
  }, email);
