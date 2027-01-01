import type { Browser } from "playwright-core";
import { erc721Abi, parseEventLogs, type Log } from "viem";
import { SEPOLIA_LAND } from "./contracts.mts";
import { clock, type Clock, type Operation } from "./moments.mts";
import type { Token } from "./shop.mts";
import { readOnly } from "./timing-views.mts";

export const freshBuyer = (id: string, operation: Operation) => operation === "buy" && (id === "UC-11b" || id === "UC-25a");

export function purchaseReceipt(raw: unknown, token: Token, buyer: string) {
  try {
    const { status, logs } = raw as { status: string; logs: Log[] };
    if (status !== "0x1" && status !== "success") return false;
    return parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: logs.filter(l => l.address.toLowerCase() === token.contract.toLowerCase()) })
      .some(e => e.args.tokenId === BigInt(token.tokenId) && e.args.to.toLowerCase() === buyer.toLowerCase());
  } catch { return false; }
}

const period = 5000;
const limit = 360_000;
type Reading = { right: boolean; text: string };
export type Visitor = { fromReceiptMs: number | null; loads: number; lastWrong: string | null; precisionMs: number };
export const emptyVisit = (): Visitor => ({ loads: 0, lastWrong: null, fromReceiptMs: null, precisionMs: period });
export function visitorPage(buyer: boolean | null, buy: boolean, settled: boolean): Reading {
  const who = buyer === null ? "no owner shown" : buyer ? "new owner" : "another owner";
  return { right: buyer === true && !buy && settled, text: who + ", " + (buy ? "Buy offered" : settled ? "no Buy" : "sale status not shown") };
}

/** One immediate navigation, then one per tick. Missed ticks never pile up. */
export async function sampleLoads(receipt: number, load: (budget: number) => Promise<Reading>, time: Clock = clock, result = emptyVisit()): Promise<Visitor> {
  const end = receipt + limit;
  while (time.now() < end) {
    result.loads++;
    const reading = await load(end - time.now()).catch(error => ({
      right: false, text: error instanceof Error && error.name === "TimeoutError"
        ? "page did not finish loading in about 5 seconds" : "page unavailable",
    }));
    const at = time.now();
    if (reading.right && at <= end) {
      result.fromReceiptMs = at - receipt;
      break;
    }
    if (!reading.right) result.lastWrong = reading.text;
    const next = receipt + Math.max(result.loads, Math.ceil((at - receipt) / period)) * period;
    if (at < end) await time.pause(Math.max(1, Math.min(next, end) - at));
  }
  return result;
}

export async function visit(browser: Browser, origin: string, token: Token, buyer: string, receipt: number, result: Visitor) {
  const path = "/shop/token/" + token.contract.toLowerCase() + "/" + token.tokenId;
  const land = token.contract.toLowerCase() === SEPOLIA_LAND;
  const owner = land ? "a.shop-landpdp__owner" : '[data-testid="detail-meta"] a[href*="/shop/accounts/"]';
  const controls = land ? '[data-testid="land-buy"]' : '[data-testid="cta-buy-now"],[data-testid="cta-buy"]';
  const off = land ? '[data-testid="land-not-for-sale"]' : '[data-testid="detail-not-for-sale"]';
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    // Routing disables the HTTP cache. There is no storage state, provider script, binding or login.
    await context.route("**/*", route => readOnly(route, origin));
    await context.routeWebSocket("**/*", socket => { void socket.close(); });
    const page = await context.newPage();
    context.on("page", extra => { void extra.close().catch(() => {}); });
    return await sampleLoads(receipt, async budget => {
      const by = Date.now() + Math.min(budget, period - 50);
      const timeout = () => Math.max(1, by - Date.now());
      await page.goto("about:blank", { timeout: timeout() });
      await page.goto(origin + path, { waitUntil: "domcontentloaded", timeout: timeout() });
      await page.waitForFunction(({ owner, controls, off }) => {
        const visible = (s: string) => [...document.querySelectorAll(s)].some(el => el.getClientRects().length);
        return visible(owner) && (visible(controls) || visible(off));
      }, { owner, controls, off }, { timeout: timeout(), polling: 100 });
      const current = new URL(page.url());
      if (current.origin !== origin || current.pathname.toLowerCase() !== path || Date.now() > receipt + limit)
        return { right: false, text: "token page unavailable" };
      const shown = await page.evaluate(({ owner, controls, off }) => {
        const visible = (s: string) => [...document.querySelectorAll(s)].find(el => el.getClientRects().length);
        const link = visible(owner);
        return { href: link?.getAttribute("href"), buy: !!visible(controls), off: !!visible(off),
          signedIn: !!visible('button[aria-label^="Account: "]') || "ethereum" in window };
      }, { owner, controls, off });
      if (shown.signedIn) return { right: false, text: "signed-out view unavailable" };
      const account = shown.href && new URL(shown.href, origin);
      return visitorPage(account ? account.origin === origin && account.pathname.toLowerCase() === "/shop/accounts/" + buyer.toLowerCase() : null,
        shown.buy, shown.off);
    }, clock, result);
  } finally { await context.close().catch(() => {}); }
}
