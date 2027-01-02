import type { Frame } from "playwright-core";
import { lobby } from "./cases-world.mts";
import { cents, centsOf, CREDIT, type Cents } from "./credits.mts";
import { Waiting } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { PAGE_MS, type Scenario } from "./scenarios.mts";
import { worldDialog } from "./world-choice.mts";
import { proveBlock, sameCredits, worldGuard } from "./world-guard.mts";
import { catalogueOf, openSection, selectItem } from "./world-purchase.mts";

const wait = { timeout: PAGE_MS };
type Priced = { contract: string; itemId: string; name: string; credits: number };

/** One copy of each item in the cart, and nothing else. */
export function checkCartQuote(body: unknown, items: readonly Priced[]) {
  type Line = { quantity?: unknown; asset?: { chainId?: unknown; contract?: string; token?: { kind?: string; itemId?: string } } };
  const lines = (body as { lines?: Line[] } | null)?.lines;
  const key = (contract = "", itemId = "") => contract.toLowerCase() + "/" + itemId;
  const asked = Array.isArray(lines) ? lines.filter(l => l.quantity === 1 && l.asset?.chainId === AMOY.chain.id && l.asset.token?.kind === "item")
    .map(l => key(l.asset!.contract, l.asset!.token!.itemId)) : [];
  const expected = items.map(i => key(i.contract, i.itemId));
  if (asked.length !== lines?.length || JSON.stringify(asked.sort()) !== JSON.stringify(expected.sort()))
    throw new Error("The Shop didn't ask for the price of one copy of each item in the cart");
}

export const cartCount = (n: number) => n ? `Cart, ${n} ${n === 1 ? "item" : "items"}` : "Cart";

const shop = (hud: Frame) => hud.getByRole("dialog", { name: /^Shop$/i });
const cart = (hud: Frame) => hud.getByRole("region", { name: "Your cart", exact: true });
const badge = (hud: Frame, n: number) => shop(hud).getByRole("button", { name: cartCount(n), exact: true });

/** What the open cart has to show: each item with its price, how many there are and what they cost together. */
async function showsCart(hud: Frame, items: readonly Priced[]) {
  await cart(hud).getByRole("heading", { name: `Your Cart (${items.length})`, exact: true }).waitFor(wait);
  for (const item of items) {
    const row = cart(hud).getByRole("listitem").filter({ has: hud.getByTitle(item.name, { exact: true }) });
    await row.getByTitle(`${item.credits.toLocaleString("en-US")} Credits each`, { exact: true }).waitFor(wait);
    await row.getByLabel("Quantity: 1", { exact: true }).waitFor(wait);
  }
  const rows = await cart(hud).getByRole("listitem").count();
  if (rows !== items.length) throw new Error(`The cart has ${rows} rows, and ${items.length} items were added`);
  const total = items.reduce((n, i) => n + i.credits, 0);
  await cart(hud).getByTitle(`${total.toLocaleString("en-US")} Credits`, { exact: true }).waitFor(wait);
  return `${items.map(i => `${i.name}, ${i.credits} Credits`).join("; ")}. Total: ${total} Credits`;
}

export const WORLD_CART: Scenario = {
  id: "IW-12", uc: "IW-12", title: "Put two wearables in the cart in the world and review the purchase",
  inWorld: true, unfilmed: true, roles: { a: "fills the cart without leaving the Shop" },
  steps({ a, sites }) {
    let hud!: Frame, before: Cents | undefined, requests = 0;
    let rows!: ReturnType<typeof catalogueOf>;
    const items: (Priced & { price: string })[] = [];
    const balance = () => centsOf(a.key, a.address, sites);
    const spent = () => items.reduce((n, i) => n + i.credits, 0);
    const adds = (which: "first" | "second") => ({
      name: `A opens a ${which} wearable and presses Add to cart. The cart's button counts it`, part: "when" as const, actor: "A",
      async run() {
        const chosen = await selectItem(hud, sites, rows, "wearable", n => cents(spent() + n + (which === "first" ? 1 : 0)) <= before!.free,
          card => !items.some(i => i.name === card.name || (i.contract === card.contract && i.itemId === card.itemId)));
        await chosen.panel.getByRole("button", { name: /^Add to cart$/i }).click(wait);
        items.push({ ...chosen.card, price: chosen.price });
        await badge(hud, items.length).waitFor(wait);
        return `${chosen.card.name} for ${chosen.price}`;
      },
    });
    return [{
      name: "A opens the Shop in the lobby with an empty cart. Nothing can be paid in this case", part: "given", actor: "A", async run(s) {
        before = await balance();
        if (before.free < 2 * CREDIT) throw new Waiting("A needs at least 2 Credits for this case");
        requests = a.wallet.wanted.length;
        // No item is staged, so any request to reserve Credits fails the case.
        await worldGuard(a, sites);
        rows = catalogueOf(a, sites);
        hud = await lobby(a, sites, s);
        await proveBlock(a.page.mainFrame());
        await proveBlock(hud);
        await openSection(hud, "wearable");
        await badge(hud, 0).waitFor(wait);
        return `${before.free / CREDIT} Credits free, ${before.held / CREDIT} held`;
      },
    }, adds("first"), adds("second"), {
      name: "A opens the cart. It has both wearables, each with its price, and the total", part: "then", actor: "A", async run() {
        await badge(hud, 2).click(wait);
        return showsCart(hud, items);
      },
    }, {
      name: "A presses Checkout. One dialog shows both wearables and lets A pay for them together", part: "when", actor: "A", async run() {
        const [request] = await Promise.all([
          a.page.waitForRequest(r => r.method() === "POST" && r.url() === sites + "/shop-api/v1/purchase-offers", wait),
          cart(hud).getByRole("button", { name: /^Checkout$/i }).click(wait),
        ]);
        checkCartQuote(request.postDataJSON(), items);
        const response = await request.response();
        if (!response || await response.finished()) throw new Error("The purchase quote did not finish");
        const view = worldDialog(a);
        for (const item of items) await view.getByTitle(item.name, { exact: true }).first().waitFor(wait);
        await view.getByRole("button", { name: /^Buy items$/i }).waitFor(wait);
      },
    }, {
      name: "A chooses Cancel. Nothing was bought, and both wearables are still in the cart", part: "then", actor: "A", async run() {
        await worldDialog(a).getByRole("button", { name: /^Cancel$/i }).click(wait);
        await worldDialog(a).waitFor({ ...wait, state: "hidden" });
        await badge(hud, 2).click(wait);
        return showsCart(hud, items);
      },
    }, {
      name: "A takes one out. The cart keeps the other one, with the new total", part: "when", actor: "A", async run() {
        const gone = items.pop()!;
        const row = cart(hud).getByRole("listitem").filter({ has: hud.getByTitle(gone.name, { exact: true }) });
        await row.getByRole("button", { name: `Remove ${gone.name}`, exact: true }).last().click(wait);
        return showsCart(hud, items);
      },
    }, {
      name: "A closes the Shop and opens it again. The cart still has that wearable", part: "then", actor: "A", async run() {
        await cart(hud).getByRole("button", { name: "Close cart", exact: true }).click(wait);
        await shop(hud).getByRole("button", { name: /^Close$/i }).click(wait);
        await shop(hud).waitFor({ ...wait, state: "hidden" });
        await openSection(hud, "wearable");
        await badge(hud, 1).click(wait);
        return showsCart(hud, items);
      },
    }, {
      name: "A has the same Credits as before. Nothing was signed or sent", part: "after", actor: "A", always: true, async run() {
        if (!before) return;
        sameCredits(before, await balance());
        if (a.wallet.bound.length || a.wallet.submissions || a.relayed.length || a.wallet.wanted.length !== requests)
          throw new Error("Unexpected wallet or relay activity");
        return `${before.free / CREDIT} Credits free, ${before.held / CREDIT} held`;
      },
    }];
  },
};
