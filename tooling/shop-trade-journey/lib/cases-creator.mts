// The catalogue's areas about a creator's store, where A is the creator, and the bell.
import { parseEther } from "viem";
import { CREATOR, owned, variants, waits } from "./case.mts";
import { holdsCredits, STAGED_CREDIT } from "./cases-credits.mts";
import { creditsOff } from "./credits.mts";
import type { Minted } from "./chain.mts";
import { fakeCredits, seesAsCreator } from "./stage.mts";
import type { Card } from "./world-guard.mts";
import { creatorTold, discounted, listingCard, paysListing } from "./creator-credits.mts";
import { forbidPaidIssue, isolateRelay } from "./polygon-relay.mts";
import { onlyOf } from "./staged.mts";
import { putsOnSale } from "./create.mts";
import {
  about, asCreator, called, requireListing, cantBuyIt, changesPrice, firstSale, EMOTE, endsDiscountInStore, finds, findsInShop, FOR_DISCOUNTS, FULL, HATS, issuesCopies, KEPT, listsInStore, madeBy, NEVER,
  OFF_SALE, ON_SALE, opensInCreate, REDUCED, seesPrice, mayPayRemoval, requireRemoval, storePage, storeRemoval, storeRow, takesOffSale, type Made,
} from "./creator.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { inbox, recentShopNotice, shopDestination, parcelAt, verifyDestination, type Notice } from "./notifications.mts";
import { creditsDown, hasCredits, INDEXED_MS, inMyItems, lower, opensBell, purchase, PAGE_MS, panelOf, watchBell, type Context, type Scenario, type Step } from "./scenarios.mts";
import { buyItem, figure, itemOf, priceIn, tokensOf, type Token } from "./shop.mts";
import { cancels, endsDiscount, issues, opensSales, payment, sellsNew } from "./stops.mts";

/** How many copies A gives away. */
const COPIES = 2;

const creator = { a: "sells its collection", b: "looks at the item" };
/** A puts an item on sale from My store, with one signature. */
const lists = (c: Context, item: () => Made, credits: number, name = "A puts it on sale in My store, with one signature"): Step => ({
  name, part: "when",
  actor: "A",
  stops: about(item, (i) => sellsNew(i, credits, i.available)),
  run: (s) => listsInStore(c, s, { name: item().name, credits }),
});
/** The item that one of Create's use cases changes: one that it puts on sale itself, in a run that sends. */
const inCreate = (c: Context, credits: number, got: (i: Made) => void): Step[] => {
  let its!: Made;
  const name = c.gas ? OFF_SALE! : ON_SALE!;
  return [
    finds(c, name, (i) => { if (!c.gas) requireListing(i); got((its = i)); }),
    ...(c.gas ? [{
      name: `A puts it on sale in Create for ${credits} Credits`, part: "given" as const,
      actor: "A",
      asks: [about(() => its, (i) => sellsNew(i, credits, i.available))],
      async run(s: StepTools) {
        await opensInCreate(c, s, HATS, name);
        await putsOnSale(c.a.page, { name, credits }, s);
      },
    }, seesPrice(c, () => its, credits, { name: `B sees it on sale for ${credits} Credits` })] : []),
  ];
};
const [FIRST, SECOND] = [2, 3];
/** No email account has published a collection, so only its own page sees the test creator's as its own. It stops
 * before the signature, so nothing is published. */
const byEmailCreator = (...names: string[]) => ({
  roles: { a: "sells the collection with an email account" }, email: true as const,
  staged: "Only A's page sees the test creator's collection, its items and its discounts as A's.",
  pending: asCreator(...names).pending!,
});
const isTheirs = (c: Context, name: string, got: (i: Made) => void): Step => ({
  name: `A's page sees “${name}”, of the test creator, as A's`, part: "given", actor: "Staged",
  async run() {
    if (c.gas || !c.a.mail || !c.a.wallet.holds || !c.creatorAddress || !c.creatorReads) throw new Error("Requires the email account and the creator, without gas");
    const item = called(await madeBy(c.sites, c.creatorAddress), name);
    await seesAsCreator(c.a, c.creatorAddress, c.creatorReads, new URL(c.sites).origin);
    got(item);
    return `Item ${item.itemId}, with ${item.available} left`;
  },
});
const cancelsIt = (c: Context, item: () => Made) => payment(gas => about(item, i => asked => {
  if (gas && !mayPayRemoval(c.a)) throw new Error("The relay may already have sent the removal");
  return onlyOf(c.a, i, cancels(i, gas))(asked);
}));
const STORE = [
  ...variants("UC-22", "Put a new item on sale", [
    {
      v: "a", title: "the first of a collection", roles: creator, ...asCreator(NEVER!),
      steps(c) {
        let item: Made | undefined;
        const its = () => item!;
        const permission = firstSale(c);
        return [
          finds(c, NEVER!, (i) => (item = i), KEPT),
          {
            name: "The Shop was never let to sell that collection", part: "given",
            actor: "Chain",
            run: () => permission.check(its()),
          },
          {
            name: "A puts it on sale in My store: it lets the Shop sell the collection, and signs the listing", part: "when",
            actor: "A",
            stops: about(its, (i) => opensSales(i.contract)),
            asks: [about(its, (i) => opensSales(i.contract)), about(its, (i) => sellsNew(i, FIRST, i.available))],
            run: (s) => listsInStore(c, s, { name: NEVER!, credits: FIRST, collection: KEPT, first: true }),
          },
          storePage(c, { name: NEVER!, credits: FIRST, collection: KEPT }),
          findsInShop(c, its),
          seesPrice(c, its, FIRST),
          ...(c.gas ? [permission.restore] : []),
        ];
      },
    },
    {
      v: "b", title: "another item", roles: creator, ...asCreator(OFF_SALE!),
      steps(c) {
        let item!: Made;
        const its = () => item;
        const removal = storeRemoval(c, { name: OFF_SALE!, credits: FIRST });
        const asks = cancelsIt(c, its);
        return [finds(c, OFF_SALE!, i => { item = i; removal.track(i.contract); }),
          lists(c, its, FIRST), removal.listed, findsInShop(c, its), seesPrice(c, its, FIRST),
          { name: "A opens Manage from the same My store tab and takes the item off sale", part: "when", actor: "A",
            stops: asks[0], asks, run: removal.remove },
          removal.removed];
      },
    },
    {
      v: "c", title: "B buys it with Credits, and A is notified", roles: { a: "sells its collection", b: "buys the item" }, staged: STAGED_CREDIT, ...asCreator(ON_SALE!),
      pending: async (sites, run) => await creditsOff(sites) ?? await asCreator(ON_SALE!).pending!(sites, run),
      steps(c) {
        let [item, card, token]: [Made?, Card?, Minted?] = [];
        let [had, price] = [NaN, NaN];
        return [
          finds(c, ON_SALE!, i => { requireListing(i); item = i; }),
          // A discount that a case before this one ended can still show for a while.
          seesPrice(c, () => item!, 1),
          c.gas ? hasCredits(c, c.b, credits => (had = credits)) : holdsCredits(c, c.b, 100),
          {
            name: "B buys it for 1 Credit", part: "when", actor: "B",
            stops: asked => paysListing(asked, c.b.address, card, false),
            asks: [asked => paysListing(asked, c.b.address, card, true)],
            async run(s) {
              card = await listingCard(c.sites, item!, c.a.address, 1);
              if (!c.gas) await fakeCredits(c.b, parseEther(card.price));
              const { minted: [mint], spent } = await purchase(c, s, 1, async () => void await buyItem(c.b.page, c.sites, item!, "credits", s, shown => {
                price = priceIn(shown);
                if (price !== 1) throw new Error(`The purchase shows ${price} Credits, and the listing asks for 1`);
              }), c.b, item!.contract);
              if (mint!.itemId !== item!.itemId) throw new Error(`The purchase gave B item ${mint!.itemId}, not ${item!.itemId}`);
              if (spent !== 0n) throw new Error("The purchase took MANA from B");
              token = mint!;
              return "B paid 1 Credit and no MANA";
            },
          },
          creditsDown(c, c.b, () => had, () => price),
          owned(c, c.b, () => token!),
          creatorTold(c, () => item!, () => token!),
        ];
      },
    },
    {
      v: "d", title: "an email account as the creator", ...byEmailCreator(OFF_SALE!),
      steps(c) {
        let item!: Made;
        return [isTheirs(c, OFF_SALE!, i => { item = i; }), lists(c, () => item, FIRST, "A puts it on sale in My store. The listing is held before signing")];
      },
    },
    {
      v: "e", title: "give copies away without paying a network fee", unfilmed: true, roles: { a: "gives copies of its item away", b: "gets them" }, ...asCreator(OFF_SALE!),
      steps(c) {
        let item!: Made;
        if (!c.gas) return [
          finds(c, OFF_SALE!, i => item = i),
          {
            name: "A starts on Sepolia and issues " + COPIES + " copies to B. The simulated relay refuses for high fees",
            part: "when", actor: "A", asks: [asked => issues(item, c.b.address, COPIES)(asked)],
            async run(s) {
              const relay = await isolateRelay(c.a, c.sites, "22e");
              const message = await issuesCopies(c, s, OFF_SALE!, c.b.address, COPIES);
              if (relay.signed.length !== 1 || relay.posts !== 1 || relay.finished !== 1 || relay.switches ||
                  c.a.wallet.wanted.length !== relay.before + 1 || c.a.cut.length) throw new Error("Expected one free issue request");
              return message;
            },
          }, {
            name: "The Shop explains that nothing was sent and offers no paid choice", part: "then", actor: "A",
            async run() {
              const dialog = c.a.page.getByRole("dialog");
              await dialog.getByRole("button", { name: "Issue", exact: true }).waitFor({ timeout: PAGE_MS });
              if (c.a.cut.length || await dialog.getByRole("button", { name: /pay.*fee/i }).count())
                throw new Error("Issuing copies offered payment");
            },
          },
        ];
        let [before, got]: [Set<string>, Token[]] = [new Set(), []];
        const held = async () => (await tokensOf(c.sites, item.contract, c.b.address)).filter((t) => itemOf(t) === item.itemId);
        return [
          finds(c, OFF_SALE!, (i) => (item = i)),
          {
            name: `A issues ${COPIES} copies of it to B in My store, with a signature and no gas`, part: "when",
            actor: "A",
            stops: (asked) => issues(item, c.b.address, COPIES)(asked),
            async run(s) {
              await forbidPaidIssue(c.a);
              before = new Set((await held()).map((t) => t.tokenId));
              return issuesCopies(c, s, OFF_SALE!, c.b.address, COPIES);
            },
          },
          storePage(c, { name: OFF_SALE!, left: () => item.available - COPIES }),
          {
            name: "B owns them", part: "then",
            actor: "B",
            async run(s) {
              got = await s.wait(`the Shop to show ${COPIES} more as B's`, async () => {
                const now = (await held()).filter((t) => !before.has(t.tokenId));
                return now.length >= COPIES ? now : undefined;
              }, INDEXED_MS);
              if (c.a.cut.length) throw new Error("Issuing copies offered payment");
              if (got.length !== COPIES) throw new Error(`B got ${got.length}`);
              await inMyItems(c, s, c.b, got);
            },
          },
          {
            name: `The item has ${COPIES} fewer left`, part: "then",
            actor: "A",
            async run(s) {
              const left = item.available - COPIES;
              await s.wait(`the Shop to have ${left} left`, async () => (called(await madeBy(c.sites, c.a.address), OFF_SALE!).available === left ? true : undefined), INDEXED_MS);
              const stock = (await (await storeRow(c, s, HATS, OFF_SALE!)).getByTestId("store-item-stock").innerText()).replace(/\s+/g, " ").trim();
              if (figure(stock) !== left) throw new Error(`My store says “${stock}”, and ${left} are left`);
              return `My store says “${stock}”`;
            },
          },
        ];
      },
    },
    {
      v: "f", title: "a wearable and an emote", roles: creator, ...asCreator(OFF_SALE!, EMOTE!),
      note: "My store puts them on sale one at a time, with a signature for each.",
      steps(c) {
        let [hat, emote]: Made[] = [];
        return [
          finds(c, OFF_SALE!, (i) => (hat = i)),
          finds(c, EMOTE!, (i) => (emote = i)),
          lists(c, () => hat!, FIRST, "A puts the wearable on sale in My store for 2 Credits"),
          storePage(c, { name: OFF_SALE!, credits: FIRST }),
          lists(c, () => emote!, SECOND, "A puts the emote on sale in My store for 3 Credits"),
          storePage(c, { name: EMOTE!, credits: SECOND }),
          seesPrice(c, () => hat!, FIRST, { name: "B sees the wearable, at its price" }),
          seesPrice(c, () => emote!, SECOND, { name: "B sees the emote, at its price" }),
        ];
      },
    },
  ]),
  ...variants("UC-23", "Change a new item", [
    {
      v: "a", title: "change its price", roles: creator, ...asCreator(ON_SALE!, OFF_SALE!),
      steps(c) {
        let item!: Made;
        const its = () => item;
        return [
          ...inCreate(c, FIRST, (i) => (item = i)),
          {
            name: "A changes its price in Create: it takes the old listing down, and signs the new one", part: "when",
            actor: "A",
            stops: about(its, (i) => cancels(i)),
            asks: [...cancelsIt(c, its), about(its, i => asked => {
              requireRemoval(c.a);
              return sellsNew(i, SECOND, i.available)(asked);
            })],
            run: (s) => changesPrice(c, s, item.name, SECOND),
          },
          seesPrice(c, its, SECOND, { name: "B sees the new price" }),
        ];
      },
    },
    {
      v: "b", title: "take it down", roles: creator, ...asCreator(ON_SALE!, OFF_SALE!),
      steps(c) {
        let item!: Made;
        const its = () => item;
        return [
          ...inCreate(c, FIRST, (i) => (item = i)),
          {
            name: "A removes it from sale in Create, and signs", part: "when",
            actor: "A",
            stops: about(its, (i) => cancels(i)),
            asks: cancelsIt(c, its),
            run: (s) => takesOffSale(c, s, item.name),
          },
          cantBuyIt(c, its),
        ];
      },
    },
    waits("c", "move listings from before to the Shop", `${CREATOR}, and listings from before the marketplace of today`, "A sells items the old way", "In My store, A moves them", "They sell at the same prices", { a: "sells its collection" }),
  ]),
  ...variants("UC-24", "Run a discount", [
    {
      v: "a", title: "create it", roles: creator, ...asCreator(FOR_DISCOUNTS!),
      steps(c) {
        let item!: Made;
        const its = () => item;
        return [
          finds(c, FOR_DISCOUNTS!, i => item = i),
          seesPrice(c, its, FULL, { name: `B sees it for ${FULL} Credits, with no discount` }),
          discounted(c, its, "when"),
          storePage(c, { discount: "active" }),
          seesPrice(c, its, REDUCED, { was: FULL, name: `B sees ${FULL} struck, and can buy it for ${REDUCED}` }),
        ];
      },
    },
    {
      v: "b", title: "end it before its time", roles: creator, ...asCreator(FOR_DISCOUNTS!),
      steps(c) {
        let item!: Made;
        const its = () => item;
        return [
          finds(c, FOR_DISCOUNTS!, i => item = i),
          seesPrice(c, its, FULL, { name: "B sees the full price before the discount" }),
          discounted(c, its, "given"),
          storePage(c, { discount: "active" }),
          seesPrice(c, its, REDUCED, { was: FULL, name: `B sees it for ${REDUCED} Credits, with ${FULL} struck` }),
          {
            name: "A ends it in My store, and its wallet pays", part: "when",
            actor: "A",
            stops: endsDiscount(() => c.a.wallet.discounts.at(-1)),
            run: (s) => endsDiscountInStore(c, s),
          },
          storePage(c, { discount: "cancelled" }),
          seesPrice(c, its, FULL, { name: "B sees the full price again" }),
        ];
      },
    },
    {
      v: "c", title: "an email account starts one", ...byEmailCreator(FOR_DISCOUNTS!),
      steps(c) {
        let item!: Made;
        return [isTheirs(c, FOR_DISCOUNTS!, i => { item = i; }), discounted(c, () => item, "when")];
      },
    },
  ]),
];

const BELL = variants("UC-34", "The bell", [
  {
    v: "a", title: "each notification once, for the right person", roles: { a: "reads its bell", b: "reads its bell" },
    note: "Reads those that earlier runs caused. A new one needs a pass that spends gas.",
    steps: (c) => [c.a, c.b].map((x) => ({
      name: `${x.name}'s bell has each of its notifications once, and none of anyone else's`, part: "then" as const,
      actor: x.name,
      onFailure: "goes on" as const,
      async run(s) {
        const listed = await opensBell(c, x, s);
        const all = (await inbox(x.key, c.sites)) as (Notice & { address: string })[];
        if (!all.length) throw new Error("it has none");
        const others = all.filter((n) => lower(n.address) !== lower(x.address));
        if (others.length) throw new Error(`${others.length} of them are someone else's`);
        const told = all.map((n) => [n.type, n.timestamp, n.metadata.link, n.metadata.price].join("|"));
        if (new Set(told).size !== told.length) throw new Error(`${told.length - new Set(told).size} are there twice`);
        const rows = await panelOf(x).getByRole("listitem").allInnerTexts();
        if (rows.length !== listed.length) throw new Error(`the panel shows ${rows.length}, and the page's list has ${listed.length}`);
        listed.forEach((n, i) => {
          if (!rows[i]!.includes(n.metadata.title ?? "")) throw new Error(`number ${i + 1} should be “${n.metadata.title}”`);
        });
        const kinds = [...new Set(all.map((n) => n.type))].map((type) => `${all.filter((n) => n.type === type).length} ${type}`);
        return `${all.length}: ${kinds.join(", ")}`;
      },
    })),
  },
  {
    v: "b", title: "marked as read, it stays read", roles: { a: "reads its bell" },
    steps(c) {
      let notice!: Notice;
      return [
        {
          name: "A marks one as read", part: "when",
          actor: "A",
          async run(s) {
            const listed = await opensBell(c, c.a, s);
            const at = listed.findIndex((n) => !n.read);
            if (at < 0) throw new Error("A has none unread: it needs a pass that spends gas");
            notice = listed[at]!;
            const row = panelOf(c.a).getByRole("listitem").nth(at);
            await row.scrollIntoViewIfNeeded();
            const answered = c.a.page.waitForResponse((r) => r.request().method() !== "GET" && new URL(r.url()).pathname.endsWith("/notifications/read"), { timeout: PAGE_MS });
            // The press below can fail first, and then nobody waits for this one.
            answered.catch(() => {});
            await row.getByRole("button", { name: /^Mark as read/ }).click();
            if (!(await answered).ok()) throw new Error("the site refused it");
            return `“${listed[at]!.metadata.title}”, with ${listed.filter((n) => !n.read).length} unread before`;
          },
        },
        {
          name: "It stays read without reloading, and after a reload", part: "then",
          actor: "A", onFailure: "goes on",
          run: (s) => watchBell(c.a, notice, s, true),
        },
      ];
    },
  },
  {
    v: "c", title: "its link opens the right page", roles: { a: "reads its bell" },
    steps(c) {
      let notice!: Notice;
      let index = -1;
      const row = () => panelOf(c.a).getByRole("listitem").nth(index);
      return [
        {
          name: "A has a recent Shop notification in the bell", part: "given", actor: "A",
          async run(s) {
            const listed = await opensBell(c, c.a, s);
            index = recentShopNotice(listed);
            if (index < 0) throw new Waiting("A needs a new Shop notification for an item, collection or store, created after 15:22 UTC on 30 December 2026");
            notice = listed[index]!;
            await row().scrollIntoViewIfNeeded({ timeout: PAGE_MS });
            return notice.metadata.title ?? notice.type;
          },
        },
        {
          name: "A presses the notification", part: "when", actor: "A",
          async run(s) {
            const link = row().getByRole("link");
            await s.shot("The notification before opening it");
            const href = await link.getAttribute("href", { timeout: PAGE_MS });
            if (!href) throw new Error("The bell offers no link for this notification");
            shopDestination(notice, c.sites, href);
            await link.click({ timeout: PAGE_MS });
          },
        },
        {
          name: "The named page opens on this site with its heading", part: "then", actor: "A",
          async run(s) {
            const target = shopDestination(notice, c.sites);
            const { page } = c.a;
            await page.waitForURL(url => url.origin !== target.origin || url.pathname.toLowerCase() === target.path, { timeout: PAGE_MS });
            if (new URL(page.url()).origin !== target.origin) throw new Error("The bell opened another site");
            const title = page.getByRole("heading", { level: 1 }).filter({ visible: true }).first();
            await title.waitFor({ timeout: PAGE_MS });
            const heading = await title.innerText({ timeout: PAGE_MS });
            await s.shot("The page the notification opened");
            const coordinates = parcelAt(target) ? await page.locator("dt").filter({ hasText: /^Coordinates$/ })
              .locator("xpath=following-sibling::dd[1]").innerText({ timeout: 5000 }).catch(() => "") : "";
            verifyDestination(target, page.url(), heading, coordinates);
            return coordinates ? heading + " " + coordinates : heading;
          },
        },
      ];
    },
  },
]);

export const CREATOR_AND_BELL: readonly Scenario[] = [...STORE, ...BELL];
