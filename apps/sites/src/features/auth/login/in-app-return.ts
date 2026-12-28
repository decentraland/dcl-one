// The in-app wallet's return to /auth/callback: its link carries `authResult` and the `state` of the sign-in this tab
// started. As with Magic's return (`claimMagicReturn`), the callback finishes only a return that matches it, once:
// a link from anywhere else (a bookmark, the history, another site) signs nobody in.

const PENDING_RETURN = "dcl:auth:in-app-return";

// A session token is one printable word; anything longer than this is not one.
const TOKEN = /^[\x21-\x7e]{1,4096}$/;

/**
 * Starts an in-app sign-in that returns to /auth/callback: remembers it in this tab and returns the `state` its return
 * link must carry. Without session storage the return could not be matched, so this throws before the reader leaves.
 */
export function beginInAppReturn(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const state = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  sessionStorage.setItem(PENDING_RETURN, state);
  return state;
}

/** Whether this return answers the sign-in this tab started; either way that sign-in is used up. */
export function claimInAppReturn(state: string | null): boolean {
  let pending: string | null = null;
  try {
    pending = sessionStorage.getItem(PENDING_RETURN);
    sessionStorage.removeItem(PENDING_RETURN);
  } catch {
    return false;
  }
  return pending !== null && state !== null && state === pending;
}

function field(from: unknown, key: string): unknown {
  return typeof from === "object" && from !== null && !Array.isArray(from) ? (from as Record<string, unknown>)[key] : undefined;
}

/** The session token an `authResult` carries (a JSON object naming it), or null when it is not one. */
export function tokenFromAuthResult(authResultRaw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authResultRaw);
  } catch {
    return null;
  }
  const stored = field(parsed, "storedToken");
  const token = field(stored, "cookieString") ?? field(stored, "jwtToken") ?? field(parsed, "token") ?? field(parsed, "cookieString");
  return typeof token === "string" && TOKEN.test(token) ? token : null;
}
