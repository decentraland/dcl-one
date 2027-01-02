// The catalogue's areas about looking around: the search, the lists and their filters, the pages about someone, favorites,
// and one's own pages. None of them sends anything, and what a case saves it takes out again.
import { readJson } from "./response.mts";
import { passLogin } from "./actor.mts";
import { asItem, byEmail, fromStore, INBOX, mustSay, pick, SALES, TRANSAK, variants, waits, type Variant } from "./case.mts";
import { lower, PAGE_MS, type Context, type Person, type Scenario, type Step } from "./scenarios.mts";
import { catalogue, itemUrl, shopApi, text, tokenUrl, type Item, type ItemRow } from "./shop.mts";
import { Waiting, type StepTools } from "./evidence.mts";

type NftRow = { nft: { name: string; contractAddress: string; tokenId: string; itemId?: string | null; owner: string } };
/** What is on sale and the lists show: they leave out the emotes for two. */
export const LISTED = "isOnSale=true&first=200&includeSocialEmotes=false";
const looks = { a: "looks around" };
const anyone = { roles: looks, signedOut: ["a" as const] };
const opens = (x: Person, c: Context, path: string) => x.page.goto(`${c.sites}/shop/${path}`);
const main = (x: Person) => x.page.getByRole("main").first();

/** A server-rendered grid makes no second catalogue request in the browser. Read its expected rows separately. */
export async function filteredCatalogue(sites: string, page: number, rarity = "epic") {
  const q = new URLSearchParams({ category: "wearable", network: "MATIC", rarity, first: "48", skip: String(page * 48), sortBy: "newest", includeSocialEmotes: "false" });
  const result = await fetch(`${sites}/shop-api/v3/catalog/items?${q}`, { signal: AbortSignal.timeout(PAGE_MS), redirect: "error" });
  return await readJson(result, "The filtered catalogue request failed") as { data: (ItemRow & { rarity: string; network: string })[]; total: number };
}

export async function browseRarity(sites: string): Promise<string> {
  for (const rarity of ["epic", "rare", "common", "uncommon", "legendary", "mythic", "unique"]) {
    if ((await filteredCatalogue(sites, 0, rarity)).total >= 49) return rarity;
  }
  throw new Waiting("A second page needs 49 Polygon wearables of one rarity");
}

/** The cards of the list that is open, once it has any. */
export async function cards(x: Person): Promise<{ text: string; item: string }[]> {
  const all = x.page.getByTestId("grid").getByRole("article");
  await all.first().waitFor({ timeout: PAGE_MS });
  // The first cards can still be another list's while the new one loads.
  await x.page.waitForTimeout(1500);
  return all.evaluateAll((list) => list.map((card) => ({ text: (card as HTMLElement).innerText.replace(/\s+/g, " "), item: card.querySelector("a[href*='/shop/']")?.getAttribute("href")?.replace(/^.*\/(?:item|token)\//, "").split("?")[0] ?? "" })));
}
const count = async (x: Person) => Number(/[\d,]+/.exec(await text(x.page, "browse-count"))?.[0].replaceAll(",", ""));
const key = (r: ItemRow) => `${lower(r.contractAddress)}/${r.itemId}`;
/** The cards of a list down to the one of `wanted`: it brings more as the page goes down. */
async function cardsTo(x: Person, wanted: string): Promise<{ text: string; item: string }[]> {
  for (let last = 0; ; ) {
    const shown = await cards(x);
    if (shown.some((s) => s.item === wanted)) return shown;
    if (shown.length === last || shown.length >= (await count(x))) throw new Error(`the item isn't among the ${shown.length} of the page`);
    last = shown.length;
    await x.page.getByTestId("grid").getByRole("article").last().scrollIntoViewIfNeeded();
    await x.page.waitForFunction((n) => document.querySelectorAll('[data-testid="grid"] article').length > n, last, { timeout: PAGE_MS }).catch(() => {});
  }
}
const strangers = (shown: { text: string; item: string }[], known: Set<string>) => shown.filter((s) => !known.has(s.item));
/** Everything the site has for a question, to compare with what a page shows. */
const rowsOf = async (c: Context, query: string) => new Set((await catalogue(c.sites, `${query}&first=1000`)).map(key));
/** The part of the filters that this is, open: some of them start closed. */
async function filter(x: Person, name: string, head = name) {
  const toggle = main(x).getByRole("button", { name: head, exact: true });
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  return main(x).getByRole("group", { name }).or(main(x).getByRole("radiogroup", { name })).first();
}
/** Picks an option of a list that opens, whichever way it is drawn. */
async function chooses(x: Person, label: string, option: string): Promise<void> {
  const box = x.page.getByRole("combobox", { name: label }).first();
  if ((await box.evaluate((e) => e.tagName)) === "SELECT") await box.selectOption({ label: option });
  else {
    await box.click();
    await x.page.getByRole("option", { name: option, exact: true }).click();
  }
}
const creditsOf = (card: { text: string }) => Number(/([\d,]+) Credits/.exec(card.text)?.[1]?.replaceAll(",", ""));
/** One thing that A does and what comes of it. */
const does = (name: string, part: Step["part"], run: (s: StepTools) => Promise<string | void>, more: Partial<Step> = {}): Step => ({ name, part, actor: "A", run, ...more });

const FINDS = variants("UC-35", "Find something in the Shop", [
  {
    v: "a", title: "with the search", ...anyone,
    steps(c) {
      let row!: ItemRow;
      return [
        does("A types an item's name, and the search suggests it", "when", async () => {
          const rows = await catalogue(c.sites, LISTED);
          row = rows.find((r) => /^[\w ]{6,24}$/.test(r.name) && rows.filter((x) => x.name.includes(r.name)).length === 1) ?? rows[0]!;
          await opens(c.a, c, "overview");
          await c.a.page.getByTestId("search-input").fill(row.name);
          await c.a.page.getByTestId("search-panel").getByRole("option").filter({ hasText: row.name }).first().waitFor({ timeout: PAGE_MS });
          return `“${row.name}”`;
        }),
        does("Its suggestion opens its page", "then", async (s) => {
          await s.shot("what the search suggests");
          await c.a.page.getByTestId("search-panel").getByRole("option").filter({ hasText: row.name }).first().click();
          await c.a.page.getByRole("heading", { level: 1, name: row.name }).waitFor({ timeout: PAGE_MS });
        }),
        does("With Enter, the list has it", "then", async () => {
          await c.a.page.getByTestId("search-input").fill(row.name);
          await c.a.page.getByTestId("search-input").press("Enter");
          await c.a.page.waitForURL(/\/shop\/items\?.*q=/, { timeout: PAGE_MS });
          const shown = await cards(c.a);
          if (!shown.some((x) => x.item === key(row))) throw new Error(`it isn't among the ${shown.length} shown`);
          return `Among ${await count(c.a)} found`;
        }),
      ];
    },
  },
  {
    v: "b", title: "with a filter, which stays when the page is loaded again", ...anyone,
    steps(c) {
      let found = 0;
      const allEpic = async () => {
        const wrong = (await cards(c.a)).filter((x) => !/\bEpic\b/i.test(x.text));
        if (wrong.length) throw new Error(`“${wrong[0]!.text}” isn't epic`);
        return count(c.a);
      };
      return [
        does("A asks for the epic ones, and gets no other", "when", async () => {
          await opens(c.a, c, "items");
          await cards(c.a);
          const before = await count(c.a);
          await (await filter(c.a, "Rarity")).getByRole("button", { name: "Epic" }).click();
          await c.a.page.waitForURL(/rarit/, { timeout: PAGE_MS });
          found = await allEpic();
          if (!found || found >= before) throw new Error(`it shows ${found}, and ${before} before it`);
          return `${found} of ${before}`;
        }),
        does("The same list comes back after loading the page again", "then", async () => {
          await c.a.page.reload();
          const now = await allEpic();
          if (now !== found) throw new Error(`it shows ${now}, and ${found} before`);
        }),
      ];
    },
  },
  {
    v: "c", title: "sorted by price", ...anyone,
    steps: (c) => [does("A sorts by the lowest price, and the cards go up from there", "then", async () => {
      await opens(c.a, c, "items");
      await cards(c.a);
      await chooses(c.a, "Sort by", "Cheapest");
      await c.a.page.waitForURL(/sort/i, { timeout: PAGE_MS });
      const prices = (await cards(c.a)).map(creditsOf).filter((n) => !Number.isNaN(n));
      if (prices.length < 2) throw new Error(`only ${prices.length} of the cards show a price in Credits`);
      const at = prices.findIndex((p, i) => i > 0 && p < prices[i - 1]!);
      if (at > 0) throw new Error(`one at ${prices[at]} Credits comes after one at ${prices[at - 1]}`);
      return `${prices.length} cards, from ${prices[0]} to ${prices.at(-1)} Credits`;
    })],
  },
  {
    v: "d", title: "on one network", ...anyone,
    steps: (c) => (["Ethereum", "Polygon"] as const).map((network) => does(`A asks for ${network}, and gets no other`, "then", async () => {
      await opens(c.a, c, "items");
      await cards(c.a);
      await (await filter(c.a, "Status")).getByRole("radio", { name: "All", exact: true }).click();
      await (await filter(c.a, "Network", "Advanced filters")).getByRole("radio", { name: network }).click();
      await c.a.page.waitForURL(/network/i, { timeout: PAGE_MS });
      const ethereum = await rowsOf(c, "network=ETHEREUM");
      if (!ethereum.size) throw new Error("the site's own list of items on Ethereum came back empty");
      const shown = await cards(c.a);
      const wrong = shown.filter((x) => ethereum.has(x.item) !== (network === "Ethereum"));
      if (wrong.length) throw new Error(`“${wrong[0]!.text}” is on the other one`);
      return `${await count(c.a)} items`;
    })),
  },
  {
    v: "e", title: "and to the cart from its card", ...anyone,
    steps(c) {
      let name = "";
      return [
        does("A adds one from the list, without opening it", "when", async () => {
          await opens(c.a, c, "items");
          await cards(c.a);
          const card = c.a.page.getByTestId("grid").getByRole("article").first();
          name = (await card.getByTestId("card-name").innerText()).trim();
          await card.hover();
          await card.getByRole("button", { name: /^Add to cart/ }).first().click();
          await c.a.page.getByTestId("subnav-cart-badge").first().waitFor({ timeout: PAGE_MS });
          return `“${name}”`;
        }),
        does("The cart has it", "then", async () => {
          await opens(c.a, c, "cart");
          await main(c.a).getByText(name).first().waitFor({ timeout: PAGE_MS });
        }),
      ];
    },
  },
  {
    v: "f", title: "several filters and the next page", ...anyone,
    steps(c) {
      let rarity: string;
      let first: string;
      const seen = new Set<string>();
      const check = async (n: number, navigate: () => Promise<unknown>) => {
        await navigate();
        await c.a.page.waitForURL(url => Number(url.searchParams.get("page") ?? 1) === n + 1, { timeout: PAGE_MS });
        const query = new URL(c.a.page.url()).searchParams;
        for (const [field, value] of new URLSearchParams(first.split("?")[1])) {
          if (query.get(field) !== value) throw new Error(`Page ${n + 1} lost the ${field} filter`);
        }
        const { data, total } = await filteredCatalogue(c.sites, n, rarity);
        if (total <= 48) throw new Error(`Only ${total} matches. A second page needs at least 49`);
        const expected = data.map(key);
        const shown = await cards(c.a);
        if (await count(c.a) !== total || shown.length !== Math.min(total - n * 48, 48) || shown.length !== expected.length) {
          throw new Error(`Page ${n + 1} has ${shown.length} cards for ${total} matches`);
        }
        for (const [i, card] of shown.entries()) {
          const row = data[i]!;
          if (seen.has(card.item)) throw new Error(`“${card.text}” appears twice`);
          if (card.item !== expected[i] || row.category !== "wearable" || row.rarity.toLowerCase() !== rarity || row.network !== "MATIC") {
            throw new Error(`Card ${i + 1} shows “${card.text}” instead of the expected ${rarity} Polygon wearable “${row.name}”`);
          }
          seen.add(card.item);
        }
        return `${shown.length} of ${total} matching items on page ${n + 1}`;
      };
      return [
        does("A opens Polygon wearables of one rarity, including those off sale", "when", async () => {
          rarity = await browseRarity(c.sites);
          first = "items?category=wearable&status=all&network=polygon&rarities=" + rarity;
          return rarity + " — " + await check(0, () => opens(c.a, c, first));
        }),
        does("The next page keeps those filters and has different items", "then", () => check(1, () => main(c.a).getByRole("button", { name: /^Next( page)?$/i }).last().click())),
        does("A narrows the price to an empty list and removes that filter", "then", async (s) => {
          await opens(c.a, c, first + "&priceMin=999999999");
          await c.a.page.getByTestId("browse-empty").waitFor({ timeout: PAGE_MS });
          await s.shot("no matching items");
          await c.a.page.getByTestId("filter-chips").getByRole("button", { name: /price/i }).click();
          await cards(c.a);
          const query = new URL(c.a.page.url()).searchParams;
          if (query.has("priceMin") || query.has("page") || !query.get("rarities")?.includes(rarity) || query.get("network") !== "polygon" || query.get("category") !== "wearable") throw new Error("removing the price did not restore the first filtered page");
        }),
      ];
    },
  },
]);

/** Opens an item that is on sale, whose creator and collection have pages. */
const opensOne = (c: Context, got: (r: ItemRow) => void): Step => does("A opens an item", "given", async () => {
  const row = await pick(c.sites, "item on sale", LISTED, fromStore);
  got(row);
  await c.a.page.goto(itemUrl(c.sites, asItem(row)));
  await c.a.page.getByRole("heading", { level: 1, name: row.name }).waitFor({ timeout: PAGE_MS });
  return `“${row.name}”`;
});
const ABOUT = variants("UC-36", "The pages about someone", [
  {
    v: "a", title: "an item's creator", ...anyone,
    steps(c) {
      let row!: ItemRow;
      return [
        opensOne(c, (r) => (row = r)),
        does("Its creator's page has the item, and nobody else's", "then", async () => {
          await main(c.a).locator('a[href*="/shop/items/creator/"]').first().click();
          await c.a.page.getByTestId("creator-hero-name").waitFor({ timeout: PAGE_MS });
          const creator = /creator\/(0x[0-9a-f]+)/i.exec(c.a.page.url())![1]!;
          const theirs = await rowsOf(c, `creator=${creator}`);
          const wrong = strangers(await cardsTo(c.a, key(row)), theirs);
          if (wrong.length) throw new Error(`“${wrong[0]!.text}” is someone else's`);
          return `${await text(c.a.page, "creator-hero-name")}, with ${await count(c.a)} items`;
        }),
      ];
    },
  },
  {
    v: "b", title: "an item's collection", ...anyone,
    steps(c) {
      let row!: ItemRow;
      return [
        opensOne(c, (r) => (row = r)),
        does("Its collection's page has the item, and no other collection's", "then", async () => {
          await main(c.a).locator('a[href*="/shop/collection/"]').first().click();
          await c.a.page.getByTestId("collection-hero-title").waitFor({ timeout: PAGE_MS });
          const wrong = (await cardsTo(c.a, key(row))).filter((x) => !x.item.startsWith(`${lower(row.contractAddress)}/`));
          if (wrong.length) throw new Error(`“${wrong[0]!.text}” is of another collection`);
          return `${await text(c.a.page, "collection-hero-title")}, with ${await count(c.a)} items`;
        }),
      ];
    },
  },
  {
    v: "c", title: "another account", ...anyone,
    steps: (c) => [
      does("A opens a token that someone sells, and goes to its owner's page", "when", async () => {
        const [resale] = (await shopApi<{ data?: NftRow[] }>(c.sites, "nfts?isOnSale=true&first=1&network=MATIC"))?.data ?? [];
        if (!resale) throw new Error("the site has no resale today");
        await c.a.page.goto(tokenUrl(c.sites, { contract: lower(resale.nft.contractAddress), tokenId: resale.nft.tokenId }));
        await main(c.a).getByRole("link", { name: /^Owner / }).click();
        await c.a.page.getByTestId("shop-account").waitFor({ timeout: PAGE_MS });
      }),
      does("It shows what that account holds, and what it made", "then", async (s) => {
        const owner = /accounts\/(0x[0-9a-f]+)/i.exec(c.a.page.url())![1]!;
        const shown = await cards(c.a);
        const rows = (await shopApi<{ data?: NftRow[] }>(c.sites, `nfts?owner=${owner}&first=1000`))?.data ?? [];
        const theirs = new Set(rows.map(({ nft }) => `${lower(nft.contractAddress)}/${nft.tokenId}`));
        const wrong = strangers(shown, theirs);
        if (wrong.length) throw new Error(`“${wrong[0]!.text}” isn't that account's`);
        await s.shot("what it holds");
        const held = await count(c.a);
        await c.a.page.getByRole("tab", { name: "Originals" }).click();
        const panel = c.a.page.getByRole("tabpanel", { name: "Originals" });
        await panel.waitFor({ timeout: PAGE_MS });
        // The tab opens on the wearables.
        const [made, wearables] = await Promise.all([rowsOf(c, `creator=${owner}`), shopApi<{ total?: number }>(c.sites, `catalog?creator=${owner}&category=wearable&first=1`).then((r) => r?.total)]);
        if (wearables === undefined) throw new Error("the site doesn't say what that account made");
        if (wearables) {
          const others = strangers(await cards(c.a), made);
          if (others.length) throw new Error(`that account didn't make “${others[0]!.text}”`);
        } else await panel.getByText("Nothing here yet").waitFor({ timeout: PAGE_MS });
        await s.wait("the page to count what it made", async () => ((await count(c.a)) === wearables ? true : undefined), PAGE_MS);
        return `${held} items held, and ${wearables} wearables made`;
      }),
    ],
  },
  waits("d", "the rankings", SALES, "The site has sales", "A opens the rankings of items, creators and collectors", "Each one has its first places, by volume and by items", looks),
]);

const heart = (x: Person) => main(x).getByRole("button", { name: /Saved by [\d,]+ (?:person|people)|[\d,]+ (?:person|people) saved this/ }).first();
const isSaved = (x: Person) => heart(x).getAttribute("aria-pressed").then((on) => on === "true");
/** Waits until the heart has nothing under way: it shows a press as done before the site has it. */
const settled = (x: Person, s: StepTools) => s.wait("the site to have what the heart shows", async () => {
  const is = await heart(x).evaluate((b) => (b.closest("[data-failed]") ? "failed" : b.closest("[data-busy]") ? "busy" : "ready"));
  if (is === "failed") throw new Error("the page says that its favorites failed");
  return is === "ready" ? true : undefined;
}, PAGE_MS);
/** Opens an item's page, and waits until its heart is right: until the account's favorites are in it shows as not saved, and a
 * press could take one out. Signed out they are in the browser, and nothing is asked. */
async function opensSaved(c: Context, row: ItemRow, s: StepTools, signedIn: boolean): Promise<void> {
  const asked = signedIn && c.a.page.waitForResponse((r) => r.request().method() === "GET" && /\/v1\/lists\/[^/]+\/picks$/.test(new URL(r.url()).pathname) && r.ok(), { timeout: PAGE_MS });
  // Handled below; a page that fails first would leave it unheard.
  if (asked) asked.catch(() => {});
  await c.a.page.goto(itemUrl(c.sites, asItem(row)));
  await heart(c.a).waitFor({ timeout: PAGE_MS });
  await asked;
  await settled(c.a, s);
}
const saves = (c: Context, signedIn: boolean, got: (r: ItemRow) => void): Step => does("A saves an item on its page", "when", async (s) => {
  const rows = (await catalogue(c.sites, LISTED)).filter(fromStore);
  for (const row of rows.slice(0, 5)) {
    await opensSaved(c, row, s, signedIn);
    if (await isSaved(c.a)) continue;
    got(row);
    await heart(c.a).click();
    await main(c.a).locator('button[aria-pressed="true"]').filter({ has: c.a.page.getByTestId("fav-count") }).or(heart(c.a).and(c.a.page.locator('[aria-pressed="true"]'))).first().waitFor({ timeout: PAGE_MS });
    await settled(c.a, s);
    return `“${row.name}”`;
  }
  throw new Error("every item it looked at was saved already");
});
/** The count beside the title, which the page only shows once it has read them all. */
const listsRead = (x: Person) => main(x).getByText(/^\d[\d,]* lists?$/).first().waitFor({ timeout: PAGE_MS });
/** The card's link to that item, and not to one whose number only begins like it. */
const linkTo = (r: ItemRow) => `a[href$="/shop/item/${key(r)}"], a[href*="/shop/item/${key(r)}?"]`;
const inFavorites = (c: Context, row: () => ItemRow, seen: () => void = () => {}): Step => does("It is among A's favorites", "then", async () => {
  await opens(c.a, c, "my-favorites");
  await main(c.a).locator(linkTo(row())).first().waitFor({ timeout: PAGE_MS });
  seen();
});
const FAVORITES = variants("UC-37", "Favorites", [
  {
    v: "a", title: "save an item, and take it out", roles: looks,
    steps(c) {
      let row!: ItemRow;
      let seen = false;
      return [
        saves(c, true, (r) => (row = r)),
        inFavorites(c, () => row, () => (seen = true)),
        does("A takes it out, and it isn't saved any more", "then", async (s) => {
          if (!row) return "Nothing was saved";
          await opensSaved(c, row, s, true);
          if (!(await isSaved(c.a))) {
            if (seen) throw new Error("it is among A's favorites, and its own page shows it as not saved");
            return "Nothing was saved";
          }
          await heart(c.a).click();
          await s.wait("the item to show as not saved", async () => ((await isSaved(c.a)) ? undefined : true), PAGE_MS);
          await settled(c.a, s);
          // Read again from the site: the list's page can also have it among its suggestions.
          await opensSaved(c, row, s, true);
          if (await isSaved(c.a)) throw new Error("it is still saved");
        }, { always: true, onFailure: "goes on" }),
      ];
    },
  },
  {
    v: "b", title: "signed out", ...anyone,
    steps(c) {
      let row!: ItemRow;
      return [saves(c, false, (r) => (row = r)), inFavorites(c, () => row)];
    },
  },
  {
    v: "c", title: "make a list, and delete it", roles: looks,
    steps(c) {
      const name = `Test list ${Date.now().toString(36)}`;
      const lists = async () => {
        await opens(c.a, c, "my-favorites");
        await c.a.page.getByRole("tab", { name: "My lists" }).click();
        await c.a.page.getByRole("tabpanel", { name: "My lists" }).waitFor({ timeout: PAGE_MS });
      };
      let [made, seen] = [false, false];
      return [
        does("A makes a list", "when", async (s) => {
          await lists();
          await main(c.a).getByRole("button", { name: "Create a list" }).first().click();
          const dialog = c.a.page.getByTestId("shop-list-editor");
          await dialog.getByRole("textbox").first().fill(name);
          await s.shot("the new list");
          made = true;
          await dialog.getByRole("button", { name: "Create list" }).click();
          await dialog.waitFor({ state: "hidden", timeout: PAGE_MS });
          await lists();
          await main(c.a).getByText(name).first().waitFor({ timeout: PAGE_MS });
          seen = true;
          return `“${name}”`;
        }),
        does("A deletes it, and it is gone", "then", async (s) => {
          if (!made) return "There was no list";
          await lists();
          await listsRead(c.a);
          if (!seen && !(await main(c.a).getByText(name).count())) return "There was no list";
          await main(c.a).getByRole("link", { name: new RegExp(name) }).first().click();
          await main(c.a).getByRole("button", { name: "Delete list" }).click();
          const dialog = c.a.page.getByTestId("shop-delete-list");
          await s.shot("what it asks before deleting it");
          await dialog.getByRole("button", { name: /^Delete/ }).click();
          await dialog.waitFor({ state: "hidden", timeout: PAGE_MS });
          await lists();
          await listsRead(c.a);
          if (await main(c.a).getByText(name).count()) throw new Error("it is still there");
        }, { always: true, onFailure: "goes on" }),
      ];
    },
  },
]);

const ACTIVITY = variants("UC-38", "An item's activity", [
  {
    v: "a", title: "who owns its copies", ...anyone,
    steps(c) {
      let item!: Item;
      return [
        does("A opens an item with copies sold", "given", async () => {
          const [sold] = ((await shopApi<{ data?: NftRow[] }>(c.sites, "nfts?category=wearable&network=MATIC&first=50"))?.data ?? []).filter((r) => r.nft.itemId);
          if (!sold) throw new Error("the site has none today");
          item = { contract: lower(sold.nft.contractAddress), itemId: sold.nft.itemId! };
          await c.a.page.goto(itemUrl(c.sites, item));
          return `“${sold.nft.name}”`;
        }),
        does("Its owners are the ones that the site has, each with a page of its own", "then", async () => {
          await c.a.page.getByTestId("item-activity").getByRole("tab", { name: "Owners" }).click();
          const rows = c.a.page.getByTestId("activity-owner");
          await rows.first().waitFor({ timeout: PAGE_MS });
          const shown = await rows.locator('a[href*="/shop/accounts/"]').evaluateAll((l) => l.map((a) => a.getAttribute("href")!.split("/accounts/")[1]!.toLowerCase()));
          const copies = ((await shopApi<{ data?: NftRow[] }>(c.sites, `nfts?contractAddress=${item.contract}&itemId=${item.itemId}&first=1000`))?.data ?? []).map((r) => lower(r.nft.owner));
          const wrong = shown.filter((o) => !copies.includes(o));
          if (!shown.length || wrong.length) throw new Error(wrong.length ? `${wrong.length} of them own none` : "none has a page");
          return `${await rows.count()} shown, of ${copies.length} copies`;
        }),
      ];
    },
  },
  waits("b", "its latest sales", SALES, "Someone bought a copy", "A opens the item's latest sales", "The sale is there, with its price, its buyer and its date", looks),
]);

/** LAND's list, past the explanation that it opens with. */
async function landList(c: Context, query = ""): Promise<void> {
  await opens(c.a, c, `lands${query}`);
  await main(c.a).getByRole("heading", { level: 1, name: "LAND" }).waitFor({ timeout: PAGE_MS });
  await c.a.page.getByRole("button", { name: "Explore lands" }).click({ timeout: 8000 }).catch(() => {});
}
const landCards = async (x: Person) => {
  await x.page.getByTestId("land-card").first().waitFor({ timeout: PAGE_MS });
  await x.page.waitForTimeout(1500);
  return x.page.getByTestId("land-card").allInnerTexts();
};
const LANDS = variants("UC-39", "Find a LAND", [
  {
    v: "a", title: "only what is on sale", ...anyone,
    steps: (c) => [does("A asks for LAND on sale, and every one has a price", "then", async () => {
      await landList(c);
      await landCards(c.a);
      await main(c.a).getByRole("radiogroup", { name: "Status" }).getByRole("radio", { name: "On Sale" }).click();
      await c.a.page.waitForURL(/\?/, { timeout: PAGE_MS });
      const shown = await landCards(c.a);
      const parts = await Promise.all(["parcel", "estate"].map((x) => shopApi<{ total?: number }>(c.sites, `nfts?category=${x}&isOnSale=true&first=1`)));
      const total = parts.reduce((n, p) => n + (p?.total ?? 0), 0);
      if ((await count(c.a)) !== total) throw new Error(`the page says ${await count(c.a)}, and the site has ${total}`);
      const free = shown.filter((t) => !/Price:\s*[\d,.]+/i.test(t));
      if (free.length) throw new Error(`“${free[0]!.replace(/\s+/g, " ")}” has no price`);
      return `${total} on sale`;
    })],
  },
  {
    v: "b", title: "by its coordinates", ...anyone,
    steps: (c) => [does("A types the coordinates of one, and gets it", "then", async (s) => {
      const [row] = (await shopApi<{ data?: (NftRow & { nft: { data?: { parcel?: { x: string; y: string } } } })[] }>(c.sites, "nfts?category=parcel&isOnSale=true&first=1"))?.data ?? [];
      const at = row?.nft.data?.parcel;
      if (!at) throw new Error("the site has no parcel on sale today");
      await landList(c);
      await landCards(c.a);
      const all = await count(c.a);
      const box = c.a.page.getByRole("searchbox", { name: "Search LAND" });
      await box.fill(`${at.x},${at.y}`);
      await box.press("Enter");
      await c.a.page.waitForURL(/search|q=/, { timeout: PAGE_MS });
      const found = c.a.page.getByTestId("land-card").locator(`a[href*="${row.nft.tokenId}"]`).first();
      // It may have been on the page before the search, so the list has to get shorter too.
      const left = await s.wait("the list to have it, and fewer than before", async () => {
        const now = await count(c.a);
        return (now < all || all === 1) && (await found.isVisible()) ? now : undefined;
      }, PAGE_MS);
      return all === 1 ? `${at.x},${at.y}, the only one on sale: this can't tell that the rest go away` : `${at.x},${at.y}, among ${left} found of ${all}`;
    })],
  },
  {
    v: "c", title: "on the map", ...anyone,
    steps: (c) => [
      does("A switches the list to the map", "when", async () => {
        await landList(c);
        await landCards(c.a);
        await main(c.a).getByRole("radiogroup", { name: "View" }).getByRole("radio", { name: "Map" }).click();
        await c.a.page.waitForURL(/isMap=true/, { timeout: PAGE_MS });
        await main(c.a).locator("canvas").first().waitFor({ timeout: PAGE_MS });
        await c.a.page.waitForTimeout(4000);
      }),
      does("A tile opens its LAND", "then", async (s) => {
        const map = main(c.a).locator("canvas").first();
        const box = (await map.boundingBox())!;
        // Not every tile is a LAND: a road or a plaza opens nothing.
        for (const [x, y] of [[0.5, 0.5], [0.4, 0.4], [0.6, 0.4], [0.35, 0.6], [0.65, 0.6]] as const) {
          await c.a.page.mouse.click(box.x + box.width * x, box.y + box.height * y);
          if (await c.a.page.waitForURL(/\/shop\/token\//, { timeout: 5000 }).then(() => true, () => false)) break;
        }
        await c.a.page.getByTestId("land-coordinates").waitFor({ timeout: PAGE_MS });
        await s.shot("the LAND that the tile opened");
        return `It is at ${(await text(c.a.page, "land-coordinates")).replace(/\s+/g, "")}`;
      }),
    ],
  },
]);

const partOf = (name: string) => name.slice(0, Math.max(2, Math.ceil(name.length / 2))).toLowerCase();
const NAMES = variants("UC-40", "Find a used NAME", [{
  v: "a", title: "on sale, by price and by its letters", ...anyone,
  steps(c) {
    const shown = async () => {
      const all = main(c.a).getByRole("article").getByRole("link");
      await all.first().waitFor({ timeout: PAGE_MS });
      await c.a.page.waitForTimeout(1500);
      return (await all.evaluateAll((l) => l.map((a) => a.getAttribute("aria-label") ?? (a as HTMLElement).innerText))).map((t) => ({ name: t.split(",")[0]!.trim(), price: Number(/([\d,.]+) MANA/.exec(t)?.[1]?.replaceAll(",", "")) }));
    };
    let [one, takesAway] = ["", false];
    return [
      does("A opens the NAMEs on resale, the cheapest first", "when", async () => {
        await opens(c.a, c, "names?section=resale");
        await shown();
        await chooses(c.a, "Sort by", "Cheapest");
        const names = await shown();
        const total = (await shopApi<{ total?: number }>(c.sites, "nfts?category=ens&isOnSale=true&first=1"))?.total;
        if ((await count(c.a)) !== total) throw new Error(`the page says ${await count(c.a)}, and the site has ${total}`);
        const at = names.findIndex((n, i) => i > 0 && !(n.price >= names[i - 1]!.price));
        if (at > 0) throw new Error(`${names[at]!.name} at ${names[at]!.price} MANA comes after one at ${names[at - 1]!.price}`);
        // One whose part some other lacks, or the search would have nothing to take away.
        const bare = names.map((n) => n.name.replace(/\.dcl\.eth$/, ""));
        const told = bare.findLast((n) => bare.some((m) => !m.toLowerCase().includes(partOf(n))));
        [one, takesAway] = [told ?? bare.at(-1)!, told !== undefined];
        return names.map((n) => `${n.name} at ${n.price} MANA`).join(", ");
      }),
      does("A types part of one, and gets it, with no NAME that doesn't have that part", "then", async (s) => {
        const box = c.a.page.getByRole("searchbox", { name: "Search NAMEs" });
        const part = partOf(one);
        await box.fill(part);
        await box.press("Enter");
        return s.wait("the list to have it, and only NAMEs with that part", async () => {
          const names = (await shown()).map((n) => n.name.replace(/\.dcl\.eth$/, ""));
          return names.includes(one) && names.every((n) => n.toLowerCase().includes(part)) ? `“${part}” brings ${names.join(", ")}${takesAway ? "" : ", as every NAME has that part: this can't tell that the rest go away"}` : undefined;
        }, PAGE_MS);
      }),
    ];
  },
}]);

const asksToSignIn = (c: Context, path: string, words: RegExp): Step => does(`${path === "settings" ? "Settings" : path === "activity" ? "Activity" : "My items"} asks to sign in`, "then", async () => {
  await opens(c.a, c, path);
  const said = main(c.a).getByRole("heading").filter({ hasText: words }).first();
  await said.waitFor({ timeout: PAGE_MS });
  await main(c.a).getByRole("button", { name: /^(Sign in|Connect)$/ }).first().waitFor({ timeout: PAGE_MS });
  return mustSay(await said.innerText(), words);
});
const OWN = variants("UC-41", "One's own pages", [
  {
    v: "a", title: "My items has what the wallet holds", roles: looks,
    steps: (c) => (["wearable", "emote"] as const).map((category) => does(`Its ${category}s are the ones that the site has for A`, "then", async () => {
      await opens(c.a, c, `my-items?section=${category}s`);
      const held = (await shopApi<{ total?: number }>(c.sites, `nfts?owner=${lower(c.a.address)}&category=${category}&first=1`))?.total ?? 0;
      if (!held) {
        await main(c.a).getByRole("heading", { name: /^Nothing here/ }).waitFor({ timeout: PAGE_MS });
        return "None, and the page says so";
      }
      await cards(c.a).catch(() => c.a.page.getByTestId("shop-asset-tile").first().waitFor({ timeout: PAGE_MS }));
      const shown = await count(c.a);
      if (shown !== held) throw new Error(`the page says ${shown}, and the site has ${held}`);
      return `${held}`;
    })),
  },
  waits("b", "Activity has what the account bought and sold", SALES, "A bought an item and sold another", "A opens Activity", "Both are there, each in its own list too", looks),
  {
    v: "c", title: "signed out, each asks to sign in and comes back", ...anyone,
    steps: (c) => [
      asksToSignIn(c, "my-items", /Sign in/i),
      asksToSignIn(c, "activity", /Sign in/i),
      asksToSignIn(c, "settings", /Get Started|Sign in/i),
      does("A signs in, and is back on Settings", "then", async (s) => {
        await main(c.a).getByRole("button", { name: /^(Sign in|Connect)$/ }).first().click();
        await passLogin(c.a, s);
        await c.a.page.waitForURL(/\/shop\/settings/, { timeout: PAGE_MS });
      }),
    ],
  },
]);

const BY_CARD: Variant[] = [
  waits("a", "MANA for a wallet account", TRANSAK, "A needs MANA to buy a LAND", "A buys MANA with a test card, from the page of LANDs", "A's MANA goes up, and the page says so", { a: "buys MANA" }),
  byEmail("b", "ETH for an email account's network fee", `${INBOX}; ${TRANSAK}`, ["A signs in with the code from the email", "A buys ETH with a test card, on the way to buying a LAND", "The purchase goes on"], "buys ETH"),
];

export const LOOKING: readonly Scenario[] = [...FINDS, ...ABOUT, ...FAVORITES, ...ACTIVITY, ...LANDS, ...NAMES, ...OWN, ...variants("UC-42", "Buy MANA or ETH with a card", BY_CARD)];
