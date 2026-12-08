/** Bump when what a place id means changes: stored watchlists then read as empty. */
export const ANALYTICS_WATCHLIST_VERSION = 1;

export interface AnalyticsWatchlist {
  version: number;
  placeIds: string[];
}

/** `AppSettings.analyticsWatchlist`: watchlists per wallet (lowercase address). Pins belong to the account. */
export type AnalyticsWatchlistByWallet = Record<string, AnalyticsWatchlist>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function uniqueStrings(values: unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string'))];
}

/** The places `address` pinned. A missing or malformed value reads as no pins, never as an error. */
export function watchlistFor(byWallet: unknown, address: string | null | undefined): string[] {
  if (!address || !isPlainObject(byWallet)) return [];
  const key = address.toLowerCase();
  if (!Object.hasOwn(byWallet, key)) return [];
  const entry = byWallet[key];
  if (!isPlainObject(entry) || entry.version !== ANALYTICS_WATCHLIST_VERSION) return [];
  return Array.isArray(entry.placeIds) ? uniqueStrings(entry.placeIds) : [];
}

/** The stored watchlists with `address`'s replaced by `placeIds`; an empty list removes the entry. */
export function withWatchlist(
  byWallet: unknown,
  address: string,
  placeIds: string[],
): AnalyticsWatchlistByWallet {
  const key = address.toLowerCase();
  const others: AnalyticsWatchlistByWallet = {};
  if (isPlainObject(byWallet)) {
    for (const [wallet, entry] of Object.entries(byWallet)) {
      if (wallet !== key && isPlainObject(entry)) {
        others[wallet] = entry as unknown as AnalyticsWatchlist;
      }
    }
  }
  const pinned = uniqueStrings(placeIds);
  if (pinned.length === 0) return others;
  return { ...others, [key]: { version: ANALYTICS_WATCHLIST_VERSION, placeIds: pinned } };
}
