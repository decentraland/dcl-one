// from: auth@e081cc6:src/components/Pages/RequestPage/RequestPage.tsx (the profile check per request and account)
// decentraland/auth is Apache-2.0.

import { useCallback, useEffect, useRef, useState } from "react";

import { signInReferrer } from "@/core/lib/referrer";
import { isIdentityExpired } from "@/data/lib/auth/expiry";
import { getIdentity } from "@/data/lib/auth/session";

import { loginPath } from "../login/redirect";
import { nextAfterSignIn } from "./profile-gate";

/** `other_account`: an account without a named profile that isn't the site session's, which only its own sign-in sets up. */
export type ProfileGateState = "checking" | "ready" | "unknown" | "other_account";

/** This page's own address without the invite's referrer, which a setup or a sign-in carries separately. */
export function ownPageTarget(here: { pathname: string; search: string }): string {
  const params = new URLSearchParams(here.search);
  params.delete("referrer");
  const query = params.toString();
  return `${here.pathname}${query ? `?${query}` : ""}`;
}

export type ProfileGate = {
  state: ProfileGateState;
  /** The account the state is for (lowercased), or null when there was none to check. */
  account: string | null;
  /**
   * Checks `account` before the page acts for it: the session's account without a named profile leaves for the setup,
   * back here with the page's referrer; another leaves for its own sign-in, or stops at `other_account` beside another
   * session. Answers whether the page may go on; an account already cleared on this page, or none, goes on at once. A
   * check of the account already being checked joins that check; one of another account drops it.
   */
  check: (account: string | null) => Promise<boolean>;
  /** Checks the same account again, after `unknown`; without the network's peer, reloads the page to read it again. */
  retry: () => void;
};

/** The profile check of a page that acts for an account, `checking` until the page names the first one. */
export function useProfileGate({ onboardingToExplorer, daoPeer }: { onboardingToExplorer: boolean; daoPeer: string | null }): ProfileGate {
  const [gate, setGate] = useState<{ state: ProfileGateState; account: string | null }>({ state: "checking", account: null });
  const cleared = useRef(new Set<string>());
  // The check in flight, which a check of the same account joins and one of another account drops.
  const running = useRef<{ account: string | null; run: AbortController; result: Promise<boolean> } | null>(null);
  useEffect(() => () => running.current?.run.abort(), []);

  const check = useCallback(
    (who: string | null) => {
      const account = who?.toLowerCase() ?? null;
      if (account !== null && running.current?.account === account) return running.current.result;
      running.current?.run.abort();
      const run = new AbortController();
      const result = (async () => {
        if (account === null || cleared.current.has(account)) return (setGate({ state: "ready", account }), true);
        setGate({ state: "checking", account });
        const here = new URL(window.location.href);
        const referrer = signInReferrer(here.searchParams);
        const next = await nextAfterSignIn(account, { redirectTo: ownPageTarget(here), referrer, onboardingToExplorer, daoPeer, signal: run.signal });
        if (run.signal.aborted) return false;
        if (next.kind === "setup") {
          // The setup sets up the site session's account: any other would be found complete there and sent back here.
          const session = getIdentity();
          const own = session && !isIdentityExpired(session) ? session.signer.toLowerCase() : null;
          if (own === account) window.location.replace(next.href);
          else if (own === null) window.location.replace(loginPath(ownPageTarget(here), { referrer }));
          else setGate({ state: "other_account", account });
          return false;
        }
        if (next.kind === "ready") cleared.current.add(account);
        setGate({ state: next.kind, account });
        return next.kind === "ready";
      })().finally(() => void (running.current?.run === run && (running.current = null)));
      running.current = { account, run, result };
      return result;
    },
    [onboardingToExplorer, daoPeer],
  );
  const retry = useCallback(() => (daoPeer ? void check(gate.account) : window.location.reload()), [check, gate.account, daoPeer]);
  return { ...gate, check, retry };
}
