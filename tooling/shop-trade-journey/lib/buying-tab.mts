import type { Page } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import type { Probe } from "./moments.mts";

export const boughtText = "You bought this. It can take a few minutes before you can sell or transfer it.";
export function cardState(cards: { matches: boolean; bought: boolean }[]) {
  const found = cards.filter(c => c.matches);
  if (!found.length) return "missing";
  if (found.length > 1) return "duplicate";
  if (!found[0]!.bought) return "published";
  return found[0] === cards[0] ? "first" : "later";
}

type Visit = {
  measure: boolean;
  /** My items must show the purchase, and the token's page must get to what its owner can do. */
  settles?: boolean;
  onToken?: boolean;
  opened?: number;
  first?: number;
  published?: number;
  alreadyPublished?: boolean;
  /** Why My items couldn't be looked at, which says nothing about what it shows. */
  unseen?: string;
};
export const buyingTabs = new WeakMap<Page, Visit>();

export function buyingProbes(page: Page, path: string, land: boolean): Probe[] {
  const visit = buyingTabs.get(page);
  if (!visit?.measure) return [];
  const tab = "B's buying tab after ";
  const openedMyItems = () => visit.opened;
  const shelf = tab + (land ? "My items → Lands" : "My items");
  return [
    { name: "You bought this", how: tab + "Continue shopping", page, read: async () => {
      if (!visit.onToken || new URL(page.url()).pathname.toLowerCase() !== path) return;
      return page.getByTestId("token-bought").filter({ hasText: boughtText }).isVisible();
    } },
    { name: "Just bought first", alreadyPublished: () => visit.alreadyPublished, how: shelf, page, openedMyItems, read: async () => visit.first ? true : undefined, observedAt: () => visit.first },
    { name: "server card shown", how: shelf, page, openedMyItems, read: async () => visit.published ? true : undefined, observedAt: () => visit.published },
  ];
}

/** The first card must identify the token itself. A bare notice elsewhere on the page proves nothing. */
async function inventory(page: Page, path: string, land: boolean) {
  const cards = page.getByTestId(land ? "land-card" : "shop-asset-tile");
  const rows = await cards.evaluateAll((elements, path) => elements.filter(el => el.getClientRects().length).map(el => ({
    matches: [el, ...el.querySelectorAll("a[href]")].some(link => link instanceof HTMLAnchorElement &&
      link.origin === location.origin && link.pathname.toLowerCase() === path),
    bought: [...el.querySelectorAll('[data-testid="card-status"]')].some(node => node.getClientRects().length && node.textContent?.trim().toLowerCase() === "just bought"),
  })), path);
  return cardState(rows);
}

/** My items opens on the wearables: what is in another section is only there. */
const SECTIONS = { land: /^Lands$/i, names: /^Names$/i };
export type Section = keyof typeof SECTIONS;

/** Leave this tab on the list only for a short observation. The token check then loads its own URL again. */
export async function visitShelf(page: Page, path: string, section: Section | undefined, visit: Visit, s: Pick<StepTools, "note" | "shot">) {
  const opts = { timeout: 6000 };
  const land = section === "land";
  let looked = false;
  visit.onToken = false;
  try {
    const link = page.locator('a[href="/shop/my-items"]:visible').first();
    if (!await link.isVisible()) await page.locator('button[aria-label^="Account: "]:visible').first().click(opts);
    await link.click({ ...opts, trial: true });
    visit.opened = Date.now();
    await link.click(opts);
    await page.waitForURL(u => u.pathname === "/shop/my-items", opts);
    if (section) {
      await page.getByRole("button", { name: SECTIONS[section] }).first().click(opts);
      await page.waitForURL(u => u.searchParams.get("section") === section, opts);
    }
    const until = Date.now() + 8000;
    let last = "";
    while (Date.now() < until) {
      const row = await inventory(page, path, land);
      looked = true;
      if (row === "first") visit.first ??= Date.now();
      if (row === "published" && (visit.first || !last || last === "missing")) {
        visit.alreadyPublished = !visit.first;
        visit.published ??= Date.now();
      }
      if (row !== last) {
        s.note("My items in the buying tab after " + (land ? "Lands" : section ? "Names" : "My items") + " — " + ({
          first: "Just bought in first place", later: "Just bought below the first card", missing: "item not shown",
          duplicate: "the item appears twice", published: "the server's card without Just bought",
        })[row]);
        last = row;
        if (row !== "missing") await s.shot("My items in the buying tab");
      }
      if (row === "published") break;
      await page.waitForTimeout(400);
    }
  } catch (e) {
    s.note("Could not measure My items in the buying tab");
    if (!looked) visit.unseen = (e instanceof Error ? e.message : String(e)).split("\n")[0]!;
  }
}
