import { readJson } from "./response.mts";
import { formatEther } from "viem";
import { AMOY } from "./places.mts";
import type { Frame, Locator } from "playwright-core";
import { lobby, visibleItems } from "./cases-world.mts";
import { Waiting, type StepTools } from "./evidence.mts";
import { PAGE_MS, type Scenario, type Step } from "./scenarios.mts";
import { itemUrl, type Item } from "./shop.mts";
import { absentResult, searchItem } from "./world-search.mts";
import { afterSignIn } from "./world-choice.mts";
import { catalogueOf, selectItem } from "./world-purchase.mts";

export type Preview = { kind: string; selected: { wearables: string[] }; rendered: { processed: boolean; wearables: { urn: string }[] } | null;
  emote?: { urn: string } | null; upperBodyEmote?: { urn: string } | null };

export async function avatars(hud: Frame): Promise<Preview[]> {
  return hud.evaluate(async () => {
    const engine = window as unknown as Window & { engine_console_command(line: string): Promise<string> };
    return JSON.parse(await engine.engine_console_command("/avatar_state all"));
  });
}

export const urnOf = (item: Item) => "urn:decentraland:amoy:collections-v2:" + item.contract.toLowerCase() + ":" + item.itemId;
// An owned copy adds its token number to the item's URN: the Backpack selects one, and the Shop's try-on has none.
const isOf = (item: Item) => {
  const urn = urnOf(item);
  return (value: string) => {
    const candidate = value.toLowerCase();
    return candidate === urn || (candidate.startsWith(urn + ":") && /^\d+$/.test(candidate.slice(urn.length + 1)));
  };
};
export function wearState(reports: Preview[], item: Item) {
  const same = isOf(item);
  const previews = reports.filter(v => v.kind === "preview");
  const waiting: string[] = [];
  for (const [i, avatar] of previews.entries()) {
    const selected = avatar.selected.wearables.some(same);
    const drawn = avatar.rendered?.wearables.some(w => same(w.urn));
    const processed = avatar.rendered?.processed;
    if (processed && selected && drawn) return { worn: true, wearing: i + 1, waiting: [] };
    if (!processed || selected || drawn)
      waiting.push("preview " + (i + 1) + (!processed ? " still drawing" : selected ? " selected only" : " rendered only"));
  }
  if (!previews.length) waiting.push("no preview yet");
  return { worn: waiting.length ? undefined : false, waiting };
}

export const isWorn = (reports: Preview[], item: Item) => wearState(reports, item).worn;

export function originalLook(hud: Frame, s: StepTools) {
  return s.wait("A's original look in the preview", async () => {
    const reports = await avatars(hud);
    return reports.some(v => v.kind === "preview" && v.rendered?.processed) ? reports : undefined;
  }, PAGE_MS);
}

// Before selection the preview still shows A's original look. Include equipped items hidden by another layer.
export function alreadyWorn(look: Preview[], item: Item) {
  const same = isOf(item);
  return look.some(v => (v.kind === "player" || v.kind === "preview") &&
    (v.selected.wearables.some(same) || v.rendered?.wearables.some(w => same(w.urn))));
}

/** The emotes in a player's wheel, from the profile that the site has. None for a player with no profile yet. */
export async function wheelOf(sites: string, owner: string): Promise<string[]> {
  const answer = await fetch(new URL("/lambdas/profiles/" + owner.toLowerCase(), sites), { signal: AbortSignal.timeout(PAGE_MS) });
  if (answer.status === 404) return [];
  if (!answer.ok) throw new Error("The site didn't say which emotes A has in the wheel: " + answer.status);
  const { avatars = [] } = await answer.json() as { avatars?: { avatar?: { emotes?: { urn: string }[] } }[] };
  return avatars[0]?.avatar?.emotes?.map(e => e.urn) ?? [];
}
export const inWheel = (wheel: string[], item: Item) => wheel.some(isOf(item));

export function correctWebItem(url: string, expected: string) {
  const at = new URL(url), to = new URL(expected);
  return at.origin === to.origin && at.pathname === to.pathname;
}

const wait = { timeout: PAGE_MS };
const grid = (section: Locator) => section.locator("article[data-rarity]:visible");
type Listing = { chainId?: number; manaWei?: string | null; category: string; listingType: string; name: string; contractAddress: string; itemId: string };
type Listings = (type: "primary" | "secondary", skip: number, name?: string) => Promise<Listing[]>;

function listings(sites: string, includeLegacySecondary = false): Listings {
  return async (type, skip, name) => {
    const query = new URLSearchParams({ category: "wearable", listingType: type, first: "48", skip: String(skip) });
    if (name) query.set("search", name);
    if (includeLegacySecondary && type === "secondary") query.set("includeLegacySecondary", "true");
    const response = await fetch(sites + "/shop-api/v3/catalog/unified?" + query, {
      redirect: "error", signal: AbortSignal.timeout(PAGE_MS),
    });
    const { data } = await readJson(response, "The node could not list " + type + " wearables") as { data: Listing[] };
    return data;
  };
}

export async function findResale<T>(list: Listings, search: (item: Item & { name: string }, row: Listing) => Promise<T>,
    matches: (row: Listing) => boolean = () => true) {
  async function* pages(type: "primary" | "secondary", name?: string) {
    for (let skip = 0; ; ) {
      const rows = await list(type, skip, name);
      if (!rows.length) return;
      yield* rows;
      skip += rows.length;
    }
  }
  outer: for await (const row of pages("secondary")) {
    if (!matches(row) || row.category !== "wearable" || row.listingType !== "secondary" || !row.name || !String(row.itemId ?? "")) continue;
    const item = { name: row.name, contract: row.contractAddress.toLowerCase(), itemId: String(row.itemId) };
    for await (const primary of pages("primary", row.name)) {
      if (primary.listingType === "primary" && primary.contractAddress.toLowerCase() === item.contract &&
          String(primary.itemId) === item.itemId) continue outer;
    }
    try { return await search(item, row); }
    catch (e) {
      if (!absentResult(e)) throw e;
      throw new Waiting("The node lists " + item.name + " only on resale, but the in-world search did not show it");
    }
  }
  throw new Waiting("The catalogue needs a wearable offered only on resale");
}

export async function manaResale(sites: string) {
  try {
    return await findResale(listings(sites, true), async (item, row) => ({
      ...item, price: formatEther(BigInt(row.manaWei!)) + " MANA",
    }), r => r.chainId === AMOY.chain.id && r.name === "Epic 01" && String(r.itemId) === "3" && /^[1-9]\d*$/.test(r.manaWei ?? ""));
  } catch (e) {
    if (e instanceof Waiting) throw new Waiting("The local Shop needs Epic 01 for MANA on resale only");
    throw e;
  }
}

async function show(hud: Frame, label: string) {
  const shop = hud.getByRole("dialog", { name: /^Shop$/i });
  const tab = shop.getByRole("tab", { name: label, exact: true });
  await tab.click(wait);
  const section = shop.locator('section[aria-label="' + label + '"]');
  await section.waitFor(wait);
  if (label === "Names") await section.getByText("Unique name", { exact: true }).waitFor(wait);
  else if (label === "Favourites" || label === "Lands") {
    const empty = section.getByText(label === "Lands" ? "No LAND on sale right now" : "Nothing saved yet", { exact: true });
    await section.getByRole("article").first().or(empty).first().waitFor(wait);
    if (await empty.isVisible()) return empty.innerText();
  } else await visibleItems(section, true);
  return label;
}

export async function search(hud: Frame, name: string) {
  const shop = hud.getByRole("dialog", { name: /^Shop$/i });
  const input = shop.getByPlaceholder("Search", { exact: true });
  await input.fill(name, wait);
  await input.press("Enter", wait);
  await shop.getByText(/^Results for .+ \([\d,]+\)$/).filter({ hasText: name }).waitFor(wait);
}

export const BROWSE_WORLD: Scenario = {
  id: "IW-11", uc: "IW-11", inWorld: true, unfilmed: true, title: "Browse the Shop and try on a wearable in the world",
  roles: { a: "browses and previews items" },
  steps({ a, sites, worldLocal }) {
    let hud!: Frame, shop!: Locator, section!: Locator, rows!: ReturnType<typeof catalogueOf>;
    let quiet!: () => void, chosen!: Awaited<ReturnType<typeof selectItem>>, tile!: Locator;
    let rarity!: string, other!: string;
    const action = (on: boolean) => tile.getByRole("button", { name: on ? /^Take off$/i : /^Try on$/i });
    const preview = async (s: StepTools, on: boolean) => {
      let last = "";
      await s.wait(on ? "the preview to render this wearable" : "the preview without this wearable", async () => {
        const { worn, wearing, waiting } = wearState(await avatars(hud), chosen.card);
        const reason = !on && wearing ? "preview " + wearing + " to take it off" : waiting.join(", ");
        if (reason && reason !== last) s.note("Waiting for " + reason);
        last = reason;
        return worn === on || undefined;
      }, PAGE_MS);
      await tile.hover(wait);
      await action(on).waitFor(wait);
    };
    const toggle = async () => {
      const button = shop.getByRole("button", { name: "Filters", exact: true });
      await button.click(wait);
      const menu = shop.getByRole("dialog", { name: "Filters" });
      await menu.locator('button[data-rarity="' + rarity + '"]').click(wait);
      await button.click(wait);
    };
    const resale = async (item: Item & { name: string; price?: string }, s: StepTools) => {
      const shown = await grid(section).evaluateAll((cards, name) => cards.flatMap(card => {
        const control = card.querySelector("button[aria-describedby][aria-pressed]");
        if (control?.textContent?.trim() !== name) return [];
        const price = document.getElementById(control.getAttribute("aria-describedby") ?? "");
        return [(price ?? card).textContent?.replace(/\s+/g, " ").trim() || "no label"];
      }), item.name);
      s.note("On sale, first page. " + item.name + (shown.length ? " shows “" + shown.join("”, “") + "”" : " is absent"));
      await s.shot("The on-sale grid before searching for " + item.name);
      const select = await searchItem(a, sites, shop, item);
      const card = select.locator("xpath=ancestor::article[1]");
      await card.getByText("Not for sale", { exact: true }).waitFor(wait);
      await s.shot(item.name + " in search, Not for sale");
      await card.hover(wait);
      if (await card.getByRole("button", { name: /^Buy$/i }).isVisible()) throw new Error("The resale card offers Buy");
      await select.click(wait);
      const panel = shop.locator("aside").filter({ has: hud.getByTitle(item.name, { exact: true }) });
      const view = panel.getByRole("button", { name: /^View$/i });
      await view.waitFor(wait);
      await s.shot("View on the item panel");
      await view.click(wait);
      const target = itemUrl(sites, item);
      await hud.getByText(target, { exact: true }).waitFor(wait);
      await s.shot("The link to the web Shop");
      const [web] = await Promise.all([a.context.waitForEvent("page", wait),
        hud.getByRole("button", { name: /^Continue$/i }).click(wait)]);
      const game = a.page;
      try {
        await web.waitForURL(u => correctWebItem(u.href, target), { ...wait, waitUntil: "domcontentloaded" });
        a.page = web;
        await web.getByRole("tab", { name: "Listings", exact: true }).click(wait);
        const rows = web.getByRole("tabpanel", { name: "Listings", exact: true }).getByTestId("activity-listing");
        await rows.first().waitFor(wait);
        if (item.price) {
          const price = rows.getByTitle(item.price, { exact: true }).and(web.locator(":visible")).first();
          await price.waitFor(wait);
          const amount = (await price.innerText()).replace(/[,\s]/g, "").replace(/MANA$/, "");
          if (amount !== item.price.split(" ")[0]) throw new Error("The visible listing price differs from " + item.price);
        }
        if (!correctWebItem(web.url(), target)) throw new Error("Listings opened another item or site");
        await s.shot(item.name + " in the web Shop's Listings" + (item.price ? " at " + item.price : ""));
        quiet();
        return item.name + " · Not for sale · View · Listings" + (item.price ? " · " + item.price : "");
      } finally { a.page = game; await web.close(); }
    };
    const mana: Step = {
      name: "Local search says Not for sale. View in the panel opens Listings at the MANA resale price",
      actor: "A", part: "then", async run(s) {
        const item = await manaResale(sites);
        const close = shop.getByRole("button", { name: "Close item" });
        if (await close.isVisible()) await close.click(wait);
        await section.getByRole("button", { name: "Exit search" }).click(wait);
        await visibleItems(section, true);
        return resale(item, s);
      },
    };
    return [{
      name: "A opens the Shop from the lobby and sees Wearables", part: "given", actor: "A", async run(s) {
        quiet = afterSignIn(a.wallet.wanted);
        rows = catalogueOf(a, sites);
        hud = await lobby(a, sites, s);
        await hud.getByRole("button", { name: /^Shop$/i }).click(wait);
        shop = hud.getByRole("dialog", { name: /^Shop$/i });
        await visibleItems(shop.locator('section[aria-label="Wearables"]'), true);
      },
    }, {
      name: "A chooses All to see the Shop home", part: "when", actor: "A", async run() {
        await shop.getByRole("tab", { name: "All", exact: true }).click(wait);
        await visibleItems(shop.locator('section[aria-label="Shop home"]'), true);
      },
    }, ...["Emotes", "Names", "Lands", "Favourites", "Wearables"].map(name => ({
      name: name === "Lands" ? "A opens Lands when the section is available" : "A opens " + name,
      part: "when" as const, actor: "A", async run() {
        if (name === "Lands" && !await shop.getByRole("tab", { name }).count()) return "Lands is not offered";
        return show(hud, name);
      },
    })), {
      name: "A chooses a wearable. The preview wears it, the card says Take off and the panel shows its details",
      part: "when", actor: "A", async run(s) {
        section = shop.locator('section[aria-label="Wearables"]');
        const look = await originalLook(hud, s);
        chosen = await selectItem(hud, sites, rows, "wearable", () => true, card => !alreadyWorn(look, card));
        tile = grid(section).filter({ has: hud.locator('button[aria-pressed="true"][aria-describedby]') });
        rarity = (await tile.getAttribute("data-rarity"))!;
        if (!/^(common|uncommon|rare|epic|legendary|exotic|mythic|unique)$/.test(rarity) ||
            await chosen.panel.getAttribute("data-rarity") !== rarity) throw new Error("The card and panel disagree about rarity");
        await chosen.panel.getByText(rarity, { exact: true }).waitFor(wait);
        await chosen.panel.getByText(/^By\s+\S/i).first().waitFor(wait);
        await preview(s, true);
        return chosen.card.name + " · " + chosen.price + " · " + rarity;
      },
    }, {
      name: "A takes it off. The preview no longer wears it and the card says Try on", part: "when", actor: "A", async run(s) {
        await action(true).click(wait);
        await preview(s, false);
      },
    }, {
      name: "A tries it on again. The preview wears it and the card says Take off", part: "when", actor: "A", async run(s) {
        await action(false).click(wait);
        await preview(s, true);
      },
    }, {
      name: "A closes the item", part: "then", actor: "A", async run() {
        await chosen.panel.getByRole("button", { name: "Close item" }).click(wait);
        await chosen.panel.waitFor({ ...wait, state: "hidden" });
      },
    }, {
      name: "A finds the same item by name", part: "when", actor: "A", async run() {
        await searchItem(a, sites, shop, chosen.card);
      },
    }, {
      name: "A search with no match says so, and A clears the search", part: "then", actor: "A", async run(s) {
        await search(hud, "qz" + Date.now());
        await section.getByText("No matches found", { exact: true }).waitFor(wait);
        await s.shot("No matches found");
        await section.getByRole("button", { name: "Exit search" }).click(wait);
        await grid(section).first().waitFor(wait);
      },
    }, {
      name: "A filters by rarity. Only matching items remain", part: "when", actor: "A", async run(s) {
        const another = grid(section).and(hud.locator(':not([data-rarity="' + rarity + '"])'));
        if (!await another.count()) throw new Waiting("The first page needs two wearable rarities");
        other = (await another.first().getAttribute("data-rarity"))!;
        await toggle();
        await s.wait("only " + rarity + " items", async () =>
          (await grid(section).count() > 0 && !await another.count()) || undefined, PAGE_MS);
      },
    }, {
      name: "Clearing the filter brings the other rarity back", part: "then", actor: "A", async run() {
        await toggle();
        await section.locator('article[data-rarity="' + other + '"]').first().waitFor(wait);
      },
    }, {
      name: "Search says Not for sale. View in the panel opens the item's Listings in the web Shop", part: "then", actor: "A",
      run: s => findResale(listings(sites), item => resale(item, s)),
    }, ...(worldLocal ? [mana] : [])];
  },
};
