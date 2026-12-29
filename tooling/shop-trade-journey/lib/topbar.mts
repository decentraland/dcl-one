// The MANA in the site's top bar around a purchase: what it showed, and when it took the new balance, with no reload.
import type { Page } from "playwright-core";
import { duration } from "./report.mts";

/** A figure the bar showed: from when, and in which document, by the time that one began. */
export type Shown = { at: number; mana: string; page: number };

/** A balance as the bar writes it: cut to the hundredth, never rounded up. */
export const inBar = (wei: bigint) => (Number(wei / 10n ** 16n) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Every figure the page's bar shows from now on, until `stop` or the page closes. */
export function watchBar(page: Page): { seen: Shown[]; stop(): void } {
  const seen: Shown[] = [];
  let on = true;
  const look = async () => {
    while (on && !page.isClosed()) {
      // A page on its way to another can't answer.
      const now = await page
        .evaluate(() => ({ mana: document.querySelector('[data-testid="navbar-mana-polygon"]')?.getAttribute("aria-label")?.match(/\d[\d.,]*/)?.[0], page: performance.timeOrigin }))
        .catch(() => undefined);
      const last = seen.at(-1);
      if (now?.mana && (now.mana !== last?.mana || now.page !== last.page)) seen.push({ at: Date.now(), mana: now.mana, page: now.page });
      await new Promise((done) => setTimeout(done, 250));
    }
  };
  void look();
  return { seen, stop: () => void (on = false) };
}

/**
 * How the bar took a purchase that the Shop called complete at `done`: the figure before it, the one it shows now, and, when
 * that is the `wanted` one, how long after `done` it came, 0 when it was there already. Only the document of that moment
 * counts, since a new one reads the balance again.
 */
export function barAfter(seen: Shown[], done: number, wanted: string): { before?: string; now?: string; ms?: number } {
  const page = seen.findLast((s) => s.at <= done)?.page;
  const here = seen.filter((s) => s.page === page);
  const last = here.at(-1);
  return { before: here[0]?.mana, now: last?.mana, ...(last?.mana === wanted ? { ms: Math.max(0, last.at - done) } : {}) };
}

/** What the check says of it, throwing when `wanted` came later than `limitMs`, or not at all in `watchedMs`. */
export function barVerdict(bar: ReturnType<typeof barAfter>, wanted: string, limitMs: number, watchedMs: number): string {
  if (!bar.now) throw new Error("the top bar showed no MANA when the purchase was complete");
  if (bar.before === wanted) throw new Error(`can't tell: the page's top bar showed ${wanted} MANA from the start`);
  if (bar.ms === undefined) throw new Error(`the top bar still showed ${bar.now} MANA ${duration(watchedMs)} after the Shop said the purchase was complete, and the wallet holds ${wanted}`);
  const told = `the top bar went from ${bar.before} to ${wanted} MANA ${bar.ms ? `${duration(bar.ms)} after` : "by the time"} the Shop said the purchase was complete`;
  if (bar.ms > limitMs) throw new Error(`${told}, over the limit of ${duration(limitMs)}`);
  return told.replace("the", "The");
}
