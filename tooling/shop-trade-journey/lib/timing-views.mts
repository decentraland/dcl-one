// These tabs only read. They never use an actor's signing binding or press a notification.
import type { Page, Route } from "playwright-core";
import { parseEther } from "viem";
import { SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_NAMES } from "./contracts.mts";
import type { Operation, Probe } from "./moments.mts";
import type { Notice } from "./notifications.mts";
import type { Person } from "./scenarios.mts";
import type { Token } from "./shop.mts";
import { READS } from "./wallet.mts";
import { LAND_ACTIONS, landOffSale, landSalePrice, landTerms } from "./watch.mts";

export const observers = new WeakSet<Page>();
export async function closeObserver(page: Page) {
  if (!observers.has(page)) return;
  const video = page.video();
  await page.close().catch(() => {});
  await video?.delete().catch(() => {});
}

export function passiveRead(method: string, url: URL, origin: string, data?: unknown) {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (method !== "POST") return false;
  const calls = Array.isArray(data) ? data : [data];
  const rpc = calls.length > 0 && calls.every(c => c && c.jsonrpc === "2.0" && [...READS, "eth_chainId", "net_version"].includes(c.method));
  if (rpc) return /\/(?:amoy|sepolia)$/.test(url.pathname) || url.hostname.endsWith(".publicnode.com");
  return url.origin === origin && ["/content/entities/active", "/shop-api/v1/profiles/faces", "/shop-api/v1/purchase-offers"].includes(url.pathname) &&
    calls.every(c => c && typeof c === "object" && !("method" in c) && !("jsonrpc" in c));
}

export type Action = { operation: Operation; actor: Person; other: Person; token: Token; price?: string };
const limit = 6000;
const opts = { timeout: limit };
export async function readOnly(route: Route, origin: string) {
  try {
    const req = route.request();
    const method = req.method();
    const url = new URL(req.url());
    if ((!req.isNavigationRequest() || url.origin === origin) && passiveRead(method, url, origin, method === "POST" ? req.postDataJSON() : undefined))
      return await route.continue();
  } catch {}
  await route.abort().catch(() => {});
}

export function success(page: Page, op: Operation): Probe {
  const selector: Record<Operation, string> = {
    buy: '[data-testid="buy-modal-complete"],[data-testid="order-complete"]',
    transfer: '[data-testid="shop-transfer-done"]', accept: '[data-testid="shop-accept-done"]',
    sell: '[data-testid="shop-sell-done"]', "change price": '[data-testid="shop-sell-done"]',
    remove: '[data-testid="shop-remove-done"]', "cancel offer": '[data-testid="shop-cancel-offer-done"]',
    offer: '[role="dialog"]', rent: 'h1,h2,h3,[role="heading"]',
  };
  return { acting: true, name: "finished", how: "acting page", read: () => op === "offer"
    ? page.getByRole("dialog", { name: "Offer sent!" }).first().isVisible()
    : op === "rent" ? page.getByRole("heading", { name: /^(LAND|Estate) rented!$/ }).first().isVisible()
    : page.locator(selector[op]).filter({ visible: true }).first().isVisible() };
}

export async function inventoryGone(page: Page, present: boolean, seen: boolean) {
  if (!present) return;
  if (seen) return false;
  if (await page.locator('[aria-busy="true"]:visible,[role="progressbar"]:visible').count()) return;
  return await page.locator('main a[href*="/token/"]:visible,[data-testid="owned-empty"]:visible').count() ? true : undefined;
}

export async function views(action: Action, origin: string, tabs: Set<Page>, stopped: () => boolean) {
  const { operation: op, actor, other, token, price } = action;
  const contract = token.contract.toLowerCase();
  const land = contract === SEPOLIA_LAND || contract === SEPOLIA_ESTATES;
  const path = "/shop/token/" + contract + "/" + token.tokenId;
  const shelf = "/shop/my-items" + (land ? "?section=land" : contract === SEPOLIA_NAMES ? "?section=names" : "");
  const moving = op === "buy" || op === "accept" || op === "transfer";
  const bidder = op === "offer" || op === "cancel offer";
  const owner = op === "accept" || op === "transfer" ? other : actor;
  const former = owner === actor ? other : actor;
  const preparations: Promise<Probe>[] = [];
  function tab(who: Person, name: string, url: string, init: (page: Page) => () => Promise<boolean | undefined>, open?: (page: Page) => Promise<void>) {
    const how = who.name + " " + name;
    const unavailable: Probe = { name, how: how + " unavailable", read: async () => undefined };
    let timer: NodeJS.Timeout;
    const timeout = new Promise<Probe>(resolve => { timer = setTimeout(() => resolve(unavailable), 8500); });
    const prepare = async (): Promise<Probe> => {
      const page = await who.context.newPage();
      observers.add(page);
      tabs.add(page);
      if (stopped()) { await closeObserver(page); throw new Error(); }
      await page.route("**/*", route => readOnly(route, origin));
      const read = init(page);
      const ready = async () => {
        await page.locator('button[aria-label^="Account: "]:visible').first().waitFor(opts);
        await open?.(page);
      };
      await page.goto(origin + url, { waitUntil: "domcontentloaded", ...opts });
      await ready();
      // Require a pre-operation sighting before inferring disappearance.
      await read();
      return { name, how, page, read, reload: async () => {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 10_000 });
        try { await page.locator('button[aria-label^="Account: "]:visible').first().waitFor(opts); }
        catch { return "account not ready" as const; }
        try { await open?.(page); }
        catch { return "view not ready" as const; }
      } };
    };
    preparations.push(Promise.race([prepare().catch(() => unavailable), timeout]).finally(() => clearTimeout(timer)));
  }

  tab(owner, "token", path, page => {
    let offered = false;
    return async () => {
      if (new URL(page.url()).pathname.toLowerCase() !== path) return;
      if (bidder) {
        const activity = page.getByTestId(land ? "land-activity" : "item-activity");
        if (!await activity.getByRole("tab", { name: /^Offers/, selected: true }).isVisible()) return;
        const row = activity.locator(land ? ".shop-landtoken__bid-row" : '[data-testid="activity-offer"]').filter({ has: page.locator('a[href*="' + actor.address + '" i]') });
        const seen = await row.first().isVisible();
        offered ||= seen;
        return op === "offer" ? seen : offered ? !seen : undefined;
      }
      if (op === "rent") return page.getByText(/^You are renting this (parcel|estate) until /i).first().isVisible();
      const owns = await page.getByTestId(land ? LAND_ACTIONS : "owner-resell").isVisible();
      if (moving) return owns;
      if (land) {
        const terms = await landTerms(page);
        if (op === "remove") return landOffSale(terms, await page.getByTestId(LAND_ACTIONS).locator("a, button").allInnerTexts());
        return !!price && landSalePrice(terms).replaceAll(",", "") === price;
      }
      if (op === "remove") return owns && !await page.getByTestId("owner-price").isVisible();
      const shown = page.locator('[data-testid="owner-price"]');
      return !!price && await shown.first().isVisible() && (await shown.allInnerTexts()).some(t => t.match(/[\d,.]+/)?.[0]?.replaceAll(",", "") === price);
    };
  }, bidder ? async p => { await p.getByTestId(land ? "land-activity" : "item-activity").getByRole("tab", { name: /^Offers/ }).click(opts); } : undefined);

  if (moving || op === "rent") {
    const item = (who: Person, entering: boolean) => tab(who, entering ? "in My items" : "gone from My items", shelf, page => {
      let present = false;
      return async () => {
        const match = page.locator('a[href="' + path + '" i], a[href^="' + path + '?" i]');
        const seen = op === "rent" ? await page.getByTestId("rented-land").filter({ has: match }).first().isVisible() : await match.first().isVisible();
        present ||= seen;
        if (entering) return seen;
        return inventoryGone(page, present, seen);
      };
    });
    item(owner, true);
    if (moving) item(former, false);
  }
  if (bidder) tab(actor, "My offers", "/shop/my-items?section=bids", page => {
    let seen = false;
    return async () => {
      const row = page.getByTestId("shop-bid-row").filter({ has: page.locator('a[href="' + path + '" i]') });
      const open = await row.getByRole("button", { name: /^Cancel bid$/, disabled: false }).first().isVisible();
      seen ||= open;
      if (op === "offer") return open;
      if (!seen || !await page.getByRole("tab", { name: /^Made/, selected: true }).isVisible()) return;
      return !open && (await row.getByText("Cancelled", { exact: true }).isVisible() ||
        await page.getByTestId("shop-empty").isVisible() || (!await row.count() && await page.getByTestId("shop-bid-row").first().isVisible()));
    };
  }, async page => { await page.getByRole("tab", { name: /^Made/ }).click(opts); });

  function bell(who: Person, type: string) {
    tab(who, type, "/shop", page => {
      let rows: Notice[] | undefined;
      const before = new Set<string>();
      let ready = false;
      page.on("response", r => {
        if (new URL(r.url()).pathname !== "/notifications/notifications" || !r.ok()) return;
        void r.json().then(({ notifications }) => { if (Array.isArray(notifications)) rows = notifications; }).catch(() => {});
      });
      return async () => {
        if (!rows) return;
        if (!ready) {
          for (const n of rows) before.add(n.id);
          ready = true;
          return;
        }
        const at = rows.findIndex(n => n.type === type && !before.has(n.id) && (
          type === "land_transfer_received" ? n.metadata.tokenId === token.tokenId :
          type === "bid_received" ? !!price && n.metadata.price === String(parseEther(price)) :
          new URL(n.metadata.link ?? "", origin).pathname.toLowerCase().endsWith("/contracts/" + contract + "/tokens/" + token.tokenId)));
        if (at < 0 || !rows[at]?.metadata.title) return false;
        const row = page.getByRole("dialog", { name: "Notifications" }).getByRole("listitem").nth(at);
        return await row.isVisible() && (await row.allInnerTexts()).join("").includes(rows[at]!.metadata.title!);
      };
    }, async page => {
      await page.getByRole("button", { name: /^Notifications(,|$)/ }).first().click(opts);
      await page.getByRole("dialog", { name: "Notifications" }).waitFor(opts);
    });
  }
  if (op === "buy" || op === "accept") bell(former, "item_sold");
  if (op === "accept") bell(owner, "bid_accepted");
  if (land && moving) bell(owner, "land_transfer_received");
  if (op === "offer") bell(other, "bid_received");
  return Promise.all(preparations);
}
