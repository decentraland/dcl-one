import type { Frame, Locator } from "playwright-core";
import type { StepTools } from "./evidence.mts";
import { disposableWallets } from "./cancelled-gate.mts";
import { loopbackAnvil, type Nodes } from "./funding.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { batchMana, paidWorld } from "./world-limits.mts";
import { guarded } from "./browser.mts";
import { PAGE_MS, type Person, type Scenario } from "./scenarios.mts";

export async function localLobby(nodes: Nodes, origin: string, enabled: boolean, env: NodeJS.ProcessEnv, wallets: readonly string[]) {
  const url = new URL(origin);
  if (!enabled || url.origin !== origin || !["http:", "https:"].includes(url.protocol) ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) || !disposableWallets(env, wallets)) return false;
  for (const place of [AMOY, SEPOLIA]) {
    const { chain, rpc } = nodes[place.name];
    if (chain.chain.id !== place.chain.id || chain.transport.url !== rpc || !await loopbackAnvil(chain, place.chain.id)) return false;
  }
  return true;
}

export function worldRun(selected: Scenario[], names: string[], local: boolean, holds: boolean, verifiedLobby = false) {
  if (!selected.some(s => s.inWorld)) return;
  if (!local && !holds && batchMana(names) !== undefined && selected.map(s => s.id).join() === names.join() &&
      selected.every(s => s.sends && !s.localOnly)) return;
  if ((!holds && !paidWorld(selected[0]!.id)) || selected.length !== 1 || names.length !== 1 || names[0] !== selected[0]!.id || (local && !verifiedLobby))
    throw new Error("Name one in-world case. Only the four capped purchases allow --spend-gas. The local Shop needs a literal loopback origin, disposable wallets and both verified Anvil forks");
}

/** Installed on the whole context before sign-in, behind any page-only response. */
export async function forbidWorldPayments(a: Person) {
  if (!a.wallet.holds) throw new Error("This case requires a wallet that sends nothing");
  await a.context.route(url => /\/(?:credit-authorizations|credits|pack-orders|payment-intents)(?:\/|$)/i.test(url.pathname), guarded(route => {
    if (["OPTIONS", "HEAD", "GET"].includes(route.request().method())) return route.fallback();
    a.cut.push("a Credits write in the world");
    return route.abort();
  }));
}

// The Explorer web driver's console command, on the frame in the buyer's own window.
export function inWorld(frame: Frame): Promise<boolean> {
  return frame.evaluate(async () => {
    const engine = window as Window & { engine_console_command?(line: string): Promise<string> };
    if (!engine.engine_console_command) return false;
    const state = JSON.parse(await engine.engine_console_command("/world_state"));
    return state.inWorld === true;
  });
}

const wait = { timeout: PAGE_MS };
const button = (where: Frame | Locator, name: RegExp) => where.getByRole("button", { name });
const dialog = (where: Frame, name: RegExp) => where.getByRole("dialog", { name });
const credits = /^[1-9][\d,]* Credits$/;
export async function visibleItems(view: Frame | Locator, shop: boolean) {
  const tiles = view.locator(shop ? "article[data-rarity]:visible" : "button[data-rarity][aria-pressed][aria-label]:visible");
  const empty = view.getByText(shop ? /^(Nothing on sale right now|No matches found)$/i : /^(No items in this category|No results)$/i);
  await tiles.first().or(empty).first().waitFor(wait);
  if (await empty.isVisible()) return;
  // The card replaces the skeleton before its thumbnail is painted.
  await tiles.evaluateAll(async cards => {
    const pictures = cards.slice(0, 6).map(card => card.querySelector("img")).filter((img): img is HTMLImageElement => !!img);
    await Promise.race([
      Promise.all(pictures.map(img => img.decode().catch(() => {}))),
      new Promise(resolve => setTimeout(resolve, 3000)),
    ]);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function item(frame: Frame) {
  const shop = dialog(frame, /^Shop$/i);
  const card = shop.getByRole("article").filter({ has: frame.getByTitle(credits) }).first();
  const select = card.locator("button[aria-describedby][aria-pressed]");
  await select.waitFor(wait);
  const name = (await select.textContent())?.trim();
  const price = await card.getByTitle(credits).getAttribute("title");
  if (!name || !price) throw new Error("The card has no name or Credits price");
  await select.click(wait);
  const panel = shop.locator("aside").filter({ has: frame.getByTitle(name, { exact: true }) });
  await panel.getByTitle(name, { exact: true }).waitFor(wait);
  await panel.getByTitle(price, { exact: true }).waitFor(wait);
  return { name, price, panel };
}

async function close(view: Locator) {
  await button(view, /^Close$/i).click(wait);
  await view.waitFor({ ...wait, state: "hidden" });
}

async function sidebar(frame: Frame, page: "shop" | "backpack") {
  const reveal = frame.getByTestId("sidebar-reveal");
  if (await reveal.isVisible()) await reveal.hover(wait);
  const rail = frame.getByRole("navigation", { name: "Main navigation" });
  await button(rail, page === "shop" ? /^Shop$/i : /^Backpack$/i).click(wait);
  const active = frame.locator(`header button[data-page="${page}"][aria-current="page"]`);
  await active.waitFor(wait);
}

export async function lobby(a: Person, sites: string, s: StepTools) {
  await a.page.goto(sites + "/play/", { ...wait, waitUntil: "domcontentloaded" });
  const hud = await s.wait("the game frame", async () => a.page.frames().find(f => {
    if (!f.url().startsWith(sites + "/")) return false;
    const url = new URL(f.url());
    return f.parentFrame() === a.page.mainFrame() && url.origin === sites && url.pathname === "/play/app.html";
  }), PAGE_MS);
  await button(hud, /^Jump In$/i).waitFor(wait);
  return hud;
}

export const WORLD: Scenario[] = [{
  id: "IW-01", uc: "IW-01", title: "Open the Shop and the Backpack in the world",
  inWorld: true, unfilmed: true, roles: { a: "visits the lobby and joins the world" },
  steps({ a, sites }) {
    let hud!: Frame, shown!: Awaited<ReturnType<typeof item>>;
    const top = () => a.page.locator("dialog[data-shell-dialog]");
    return [{
      name: "A reaches the lobby", part: "given", actor: "A", async run(s) {
        hud = await lobby(a, sites, s);
      },
    }, {
      name: "A opens the Shop from the lobby", part: "when", actor: "A", async run() {
        await button(hud, /^Shop$/i).click(wait);
        await visibleItems(dialog(hud, /^Shop$/i), true);
      },
    }, {
      name: "A opens an item and sees its name and price in Credits", part: "then", actor: "A", async run() {
        shown = await item(hud);
        return shown.name + " for " + shown.price;
      },
    }, {
      name: "Buy item opens the purchase dialog on the top page", part: "when", actor: "A", async run() {
        await button(shown.panel, /^Buy item$/i).click(wait);
        await top().getByRole("heading", { name: /^Buy item$/i }).waitFor(wait);
        await top().getByTitle(shown.name, { exact: true }).waitFor(wait);
        await button(top(), /^Cancel$/i).waitFor(wait);
      },
    }, {
      name: "A chooses Cancel. The dialog closes without asking the wallet", part: "then", actor: "A", async run() {
        await button(top(), /^Cancel$/i).click(wait);
        await top().waitFor({ ...wait, state: "hidden" });
        await visibleItems(dialog(hud, /^Shop$/i), true);
      },
    }, {
      name: "A closes the Shop and opens Wearables in the Backpack", part: "when", actor: "A", async run() {
        await close(dialog(hud, /^Shop$/i));
        await button(hud, /^Customize$/i).click(wait);
        const wearables = button(dialog(hud, /^Backpack$/i), /^Wearables$/i);
        await wearables.click(wait);
        await wearables.and(hud.locator('[aria-current="true"]')).waitFor(wait);
        await visibleItems(dialog(hud, /^Backpack$/i), false);
      },
    }, {
      name: "A opens Emotes in the Backpack", part: "then", actor: "A", async run() {
        const emotes = button(dialog(hud, /^Backpack$/i), /^Emotes$/i);
        await emotes.click(wait);
        await emotes.and(hud.locator('[aria-current="true"]')).waitFor(wait);
        await visibleItems(dialog(hud, /^Backpack$/i), false);
      },
    }, {
      name: "A closes the Backpack and chooses Jump In. The engine confirms A is in the world", part: "when", actor: "A", async run(s) {
        await close(dialog(hud, /^Backpack$/i));
        await button(hud, /^Jump In$/i).click(wait);
        await s.wait("the engine to report inWorld", async () => await inWorld(hud) || undefined, PAGE_MS);
        return "/world_state reports inWorld=true";
      },
    }, {
      name: "A opens the Shop again from the sidebar", part: "then", actor: "A", async run() {
        await sidebar(hud, "shop");
        await visibleItems(hud, true);
      },
    }, {
      name: "A closes the Shop and opens the Backpack from the sidebar", part: "then", actor: "A", async run() {
        const bar = hud.locator('header').filter({ has: hud.locator('button[data-page="shop"][aria-current="page"]') });
        await close(bar);
        await sidebar(hud, "backpack");
        await button(hud, /^Wearables$/i).waitFor(wait);
        await button(hud, /^Emotes$/i).waitFor(wait);
        await visibleItems(hud, false);
      },
    }];
  },
}];
