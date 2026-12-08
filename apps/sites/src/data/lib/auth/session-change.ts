import { useEffect, useRef } from "react";
import { useRevalidator, useRouteLoaderData } from "react-router";

import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";

/**
 * The verified-wallet cookie (`dcl_wallet_verified`) changes only through `POST /auth/callback`, a
 * plain fetch the router never sees, so root's data (the session's verified wallet, which page views
 * send as `userId`) would stay as it was. A completed post marks the session changed; root's
 * shouldRevalidate reloads its data while a change has not reached it.
 *
 * The mark is cleared when root's data reloads after a shouldRevalidate that asked for it, not inside
 * shouldRevalidate: React Router also calls it to decide what a `prefetch="intent"` link preloads
 * (react-router `dom/ssr/links.js`, getNewMatchesForLinks), so hovering a link would otherwise use
 * the mark up without any navigation.
 */

export const AUTH_CALLBACK_PATH = "/auth/callback";

let generation = 0;
let pending = 0;
let requested = 0;
let revalidateRoot: (() => void) | null = null;
let reloadBeforeMount = false;
let signOutAnswered = 0;

export function markSessionChanged(opts: { revalidate?: boolean } = {}): void {
  generation += 1;
  pending = generation;
  if (!opts.revalidate) return;
  if (revalidateRoot) revalidateRoot();
  else reloadBeforeMount = true;
}

export function sessionChangePending(): boolean {
  if (!pending) return false;
  requested = pending;
  return true;
}

export function sessionChangeApplied(): void {
  if (signOutAnswered && requested >= signOutAnswered) {
    signOutAnswered = 0;
    restoreTrackedUser();
  }
  if (pending && requested === pending) pending = 0;
}

export function resetSessionChangeForTests(): void {
  generation = 0;
  pending = 0;
  requested = 0;
  revalidateRoot = null;
  reloadBeforeMount = false;
  signOutAnswered = 0;
}

export function beginSignOut(): void {
  signOutAnswered = 0;
  dropTrackedUser();
  markSessionChanged();
}

export function signedOutElsewhere(): void {
  beginSignOut();
  markSessionChanged({ revalidate: true });
}

export type AuthCallbackAnswer = { ok: boolean; status: number };

export async function postAuthCallback(
  body: { token: string } | { signout: true },
  opts: { keepalive?: boolean; revalidate?: boolean } = {},
): Promise<AuthCallbackAnswer | null> {
  let response: Response;
  try {
    response = await fetch(AUTH_CALLBACK_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
  } catch {
    // A sign-out that never reached the server keeps the account left out (the visitor asked to sign
    // out) and the reload beginSignOut asked for.
    return null;
  }
  void response.body?.cancel().catch(() => {});
  const answer = { ok: response.ok, status: response.status };
  markSessionChanged({ revalidate: opts.revalidate });
  // Only a successful answer settles the change: after a failed one (a 5xx, a gateway error) the
  // cookie may be unchanged, so a sign-out keeps the account left out and a sign-in restores nothing.
  if (!answer.ok) return answer;
  if ("signout" in body) signOutAnswered = generation;
  else {
    signOutAnswered = 0;
    restoreTrackedUser();
  }
  return answer;
}

/**
 * Mounted once, inside the router: lets a session change reload the page's data in place, and marks
 * the change applied when root's data reloads. Mounted again after the root error page gave way
 * (`App` unmounts while it shows), it applies a change a reload was asked for: root's data in hand
 * came from a navigation that ran the root loader while the change was pending.
 */
export function useSessionChangeRevalidation(): void {
  const revalidator = useRevalidator();
  const latest = useRef(revalidator);
  latest.current = revalidator;
  useEffect(() => {
    const revalidate = () => void latest.current.revalidate();
    revalidateRoot = revalidate;
    if (requested) sessionChangeApplied();
    if (reloadBeforeMount) {
      reloadBeforeMount = false;
      revalidate();
    }
    return () => {
      if (revalidateRoot === revalidate) revalidateRoot = null;
    };
  }, []);
  const rootData = useRouteLoaderData("root");
  const seen = useRef(rootData);
  useEffect(() => {
    if (seen.current === rootData) return;
    seen.current = rootData;
    sessionChangeApplied();
  }, [rootData]);
}
