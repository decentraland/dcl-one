// The referral attribution address a visit carries: the `referrer` query parameter, and the invite page's copy in this
// tab's session storage.

const REFERRER_RE = /^0x[a-fA-F0-9]{40}$/;

export const REFERRER_STORAGE_KEY = "dcl_referrer";

/** A referrer only when it is exactly a wallet address, lowercased; anything else is none. */
export function parseReferrer(value: string | null | undefined): string | null {
  if (!value || !REFERRER_RE.test(value)) return null;
  return value.toLowerCase();
}

/**
 * The referrer a sign-in carries: the one the social provider brought back in its state, which wins, or else the
 * query's `referrer`. Each is used only when it is a wallet address.
 */
export function signInReferrer(search: URLSearchParams, fromState: string | null = null): string | null {
  return parseReferrer(fromState) ?? parseReferrer(search.get("referrer"));
}

/**
 * Keeps a valid referrer for this tab, so it survives the invite → download hop when the query loses it; anything else
 * clears the stored one, so an earlier invite is never reused. Session storage, not local: a short scope.
 */
export function storeReferrer(value: string | null | undefined): void {
  const referrer = parseReferrer(value);
  try {
    if (referrer) window.sessionStorage.setItem(REFERRER_STORAGE_KEY, referrer);
    else window.sessionStorage.removeItem(REFERRER_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; the query parameter still carries the referrer.
  }
}

function readStoredReferrer(): string | null {
  try {
    return parseReferrer(window.sessionStorage.getItem(REFERRER_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * The referrer of a download: the query's when it has one, which is authoritative (an invalid one clears the stored
 * referrer and yields none, so this download is not credited to an earlier invite); the stored one otherwise. It
 * writes storage, so call it from an effect or a handler, never during render.
 */
export function resolveReferrer(search: string = window.location.search): string | null {
  const raw = new URLSearchParams(search).get("referrer");
  if (raw !== null) {
    const fromUrl = parseReferrer(raw);
    if (!fromUrl) storeReferrer(null);
    return fromUrl;
  }
  return readStoredReferrer();
}

/** `url` (absolute or a path) with `referrer` set on it; unchanged without one. */
export function withReferrer(url: string, referrer: string | null): string {
  if (!referrer) return url;
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
  const parsed = new URL(url, "http://referrer.invalid");
  parsed.searchParams.set("referrer", referrer);
  return absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}
