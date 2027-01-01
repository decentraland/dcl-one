// The small pieces every seller and marketplace page shares, on the shared atoms and the Shop's wallet seam:
// a query client when the host has none, the connected wallet's EIP-1193 provider, the sign-in gate,
// exact MANA amounts, the outage explanation for a route whose index has not caught up, the wrong-network
// notice (switching only on the owner's click), and the progress of a wallet write.

import type { Exit } from "@shop/checkout/chain/attempts";
import { payInstead } from "@shop/checkout/lib/relay-refusal";
import { relayLimitText, relayWaitText } from "@shop/checkout/lib/errors";
import { CANT_COMPLETE, MetaTransactionError, relayRejectsCall } from "../lib/metaTx";
import { NOT_DONE, SIGN_IN_CHANGED } from "../lib/paidCall";
import type { ReviewToken } from "@shop/model/review";
import { signInNow, useSignInNow } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useContext, useMemo, useState, type ReactNode } from "react";

import { Alert, Button, EmptyState, ManaAmount as SharedManaAmount, Spinner } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import { useShopWallet, type ShopWalletState } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceSession } from "@shop/market/access-rule";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { isShopApiError } from "@shop/api/client";
import { dataUnavailable } from "@shop/market/lib/api";
import { declined, failureFor, isTxPending, isTxReverted, noFundsForFee, OutcomeUnknownError, WalletAccountChangedError } from "../lib/tx";
import { reportShopFailure, type ShopAccountKind, type ShopFlow } from "../lib/failureReport";
import { useSignerAway } from "../signerAway";
import "../market.css";

let fallbackClient: QueryClient | null = null;

/** Pages use react-query; a host without a QueryClientProvider (a bare Explorer mount, a test) gets one. */
export function EnsureQueryClient({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  if (existing) return <>{children}</>;
  fallbackClient ??= new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 30_000 } } });
  return <QueryClientProvider client={fallbackClient}>{children}</QueryClientProvider>;
}

/**
 * The provider a write signs with: the connected web3 wallet's. With `managed`, a web2 account's in-app signer too: it
 * signs typed data only, so only a write that never sends a transaction of its own may take it (a relayed Polygon
 * meta-transaction, an off-chain trade).
 */
export function useShopProvider({ managed = false }: { managed?: boolean } = {}): Eip1193Provider | null {
  const wallet = useShopWallet();
  // As the Marketplace decides (marketplaceSession): a web3 kind the host only guessed signs as web2 would.
  const kind = marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind;
  const signs = kind === "web3" || (managed && kind === "web2");
  return useMemo(() => (signs ? (wallet.host?.provider?.() ?? null) : null), [signs, wallet.host]);
}

/** The web3 wallet's provider of a sign-in read as it is now (`ShopWalletState.now`); null when it isn't a web3 one. */
export function web3ProviderOf({ session, host }: ReturnType<ShopWalletState["now"]>): Eip1193Provider | null {
  return marketplaceSession(session, host?.web3Usable !== false).kind === "web3" ? (host?.provider?.() ?? null) : null;
}

/** Whether the host signs with the in-app signer (an email account's): nobody is asked to confirm, so no copy says so. */
export function useSignsInApp(): boolean {
  return useShopWallet().host?.walletKind === "managed";
}

/**
 * Whether the account's writes go through the relay only (`marketplaceSession`'s web2): they never fall back to a
 * transaction the wallet sends and pays for. A browser wallet the session can't vouch for is one too, and still asks. An
 * account that signed in with a wallet that isn't here isn't one: nothing signs for it until it connects one.
 */
export function useRelaysOnly(): boolean {
  const wallet = useShopWallet();
  const away = useSignerAway();
  return away !== "web3" && marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind === "web2";
}

export function ShopPage({ title, actions, children, className }: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <EnsureQueryClient>
      <section className={`mk-page${className ? ` ${className}` : ""}`}>
        <header className="mk-page__head">
          <h1 className="mk-page__title">{title}</h1>
          {actions ? <div className="mk-page__actions">{actions}</div> : null}
        </header>
        {children}
      </section>
    </EnsureQueryClient>
  );
}

export function SignInGate({ title, body }: { title: string; body: string }) {
  const { host } = useShopWallet();
  return (
    <EmptyState
      appearance="shop"
      titleAs="h2"
      variant="screen"
      title={title}
      subtitle={body}
      actions={host?.onSignIn && <Button size="md" onClick={() => host.onSignIn?.()}>Sign in</Button>}
      data-testid="shop-signin-gate"
    />
  );
}

/**
 * What an account with nothing here to sign for it is told, and what would let it. An email account is never asked to connect a
 * wallet: it signs in again for what its own signer does (`managed`), as does one nobody knows how it signed in, and what needs a web3 wallet isn't available to it, which
 * is all it is told (`byEmail`).
 */
export function useNoSigner(managed: boolean): { byEmail: boolean; signsIn: boolean; action?: { label: string; run: () => void } } {
  const { host, session, signInUnknown } = useShopWallet();
  const byEmail = session.kind === "web2";
  if (signInUnknown || (byEmail && managed)) return { byEmail, signsIn: true, action: host?.onSignIn && { label: "Sign in", run: () => host.onSignIn?.() } };
  return { byEmail, signsIn: false, action: byEmail || !host?.onConnectWallet ? undefined : { label: "Connect a wallet", run: () => host.onConnectWallet?.() } };
}

/** A write needs something that signs it: what this account lacks, never offering it Credits instead. */
export function WalletRequired({ what, managed = false }: { what: string; managed?: boolean }) {
  const { account } = useShopWallet();
  const { byEmail, signsIn, action } = useNoSigner(managed);
  return (
    <Alert
      tone="warning"
      data-testid="shop-wallet-required"
      actions={
        action ? (
          <Button size="sm" onClick={action.run}>
            {action.label}
          </Button>
        ) : undefined
      }
    >
      {signsIn ? "Sign in again to continue." : byEmail ? `${what} isn't available from this account.` : `${what} needs a web3 wallet to sign${account ? ` for ${account.slice(0, 6)}…${account.slice(-4)}` : ""}.`}
    </Alert>
  );
}

/**
 * What stands in for a write's form when it cannot sign for the signed-in account; null when it can. A write signs with the
 * wallet's CURRENT account, so it only proceeds when that is the signed-in account: a session with no wallet here is told that
 * it needs one, and a wallet moved to another account is an explicit switch (sign in again as it, or move the wallet back), never a
 * silent signature for someone else.
 */
export function useWalletBlock(what: string, { managed = false }: { managed?: boolean } = {}): ReactNode | null {
  const wallet = useShopWallet();
  const provider = useShopProvider({ managed });
  if (!provider || (wallet.signInUnknown && wallet.accountMismatch)) return <WalletRequired what={what} managed={managed} />;
  if (wallet.accountMismatch && wallet.walletAccount && wallet.account)
    return (
      <Alert
        tone="warning"
        role="alert"
        data-testid="shop-account-mismatch"
        actions={
          wallet.host?.onSwitchAccount ? (
            <Button size="sm" variant="secondary" onClick={() => wallet.host?.onSwitchAccount?.()}>
              Sign in as {shortAddr(wallet.walletAccount)}
            </Button>
          ) : undefined
        }
      >
        Your wallet is on {shortAddr(wallet.walletAccount)}, but you are signed in as {shortAddr(wallet.account)}. {what} signs with your wallet, so switch it back to{" "}
        {shortAddr(wallet.account)}, or sign in as {shortAddr(wallet.walletAccount)}.
      </Alert>
    );
  return null;
}

/** `valueClassName`: styles the figure alone, such as a price that wraps. `tip={false}`: a total of both networks, whose mark names neither. */
export function ManaAmount({ wei, network = "polygon", className, valueClassName, decimals, tip }: { wei: bigint; network?: "polygon" | "ethereum"; className?: string; valueClassName?: string; decimals?: number; tip?: boolean }) {
  return (
    <SharedManaAmount
      className={`mk-mana${className ? ` ${className}` : ""}`}
      valueClassName={valueClassName}
      amount={formatMana(wei as ManaWei, { group: true, decimals })}
      network={network}
      iconSize={14}
      tip={tip}
    />
  );
}

export function manaNetworkOf(chainId: number): "polygon" | "ethereum" {
  return isPolygon(chainId) ? "polygon" : "ethereum";
}

/** A read failed: a 503 unavailable envelope is an index still catching up; anything else is a plain error with retry. */
export function LoadFailure({ error, what, onRetry }: { error: unknown; what: string; onRetry?: () => void }) {
  const outage = dataUnavailable(error);
  // Inside the sentence it starts in lower case; LAND and NAMEs keep theirs.
  const named = what.charAt(0).toLowerCase() + what.slice(1);
  return (
    <Alert tone={outage ? "warning" : "error"} role="alert" data-testid={outage ? "shop-outage" : "shop-error"} actions={onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button> : undefined}>
      {outage
        ? `We can't load ${named} right now: our index is still catching up. Nothing is missing from your account; try again later.`
        : `We couldn't load ${named}.`}
    </Alert>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="mk-loading" role="status" aria-busy="true">
      <Spinner variant="light" size={24} aria-hidden />
      <span>{label}</span>
    </div>
  );
}

/** The wallet is on another chain than the action needs: say so, and switch only from this click. */
export function NetworkNotice({ chainId }: { chainId: number }) {
  const wallet = useShopWallet();
  if (wallet.chainId === null || wallet.chainId === chainId) return null;
  return (
    <Alert
      tone="warning"
      data-testid="shop-network-notice"
      actions={
        <Button size="sm" variant="secondary" disabled={wallet.pendingChainId != null} onClick={() => void wallet.switchTo(chainId)}>
          {wallet.pendingChainId != null ? "Confirm in your wallet…" : `Switch to ${chainLabel(chainId)}`}
        </Button>
      }
    >
      Your wallet is on {chainLabel(wallet.chainId)}. This runs on {chainLabel(chainId)}.
    </Alert>
  );
}

export type WriteState = { kind: "idle" } | { kind: "working"; label: string } | { kind: "done"; hash: string | null; label: string } | { kind: "failed"; error: unknown };

/** Whether a write without an answer went out, or may have: it isn't known to have failed. */
const unanswered = (error: unknown): error is OutcomeUnknownError | MetaTransactionError => error instanceof OutcomeUnknownError || (error instanceof MetaTransactionError && !error.notSent);
export const mayStillComplete = (error: unknown): boolean => unanswered(error) || isTxPending(error) || isTxPending((error as { cause?: unknown } | null)?.cause);

/** The relay sent nothing, for reasons of its own. */
const NOT_COVERED = NOT_DONE;

/** Said of what was sent, or may have been, with no answer since. `wait`: how long the relay asks to wait. */
export const unconfirmedText = (wait?: string): string => ["We couldn't confirm whether the transaction went through. It may still complete, so check before trying again.", wait].filter(Boolean).join(" ");

/** What a failed write means to its owner: declined, still pending, reverted, wrong network, or an error. `relaysOnly`: an email account's. */
export function writeFailureText(thrown: unknown, relaysOnly = false): string {
  const error = failureFor(thrown, relaysOnly);
  if (unanswered(error)) {
    return unconfirmedText(error instanceof OutcomeUnknownError ? error.wait : relayWaitText(error));
  }
  const limit = relayLimitText(error);
  if (limit) return limit;
  // The relay's own words are for operators. Where its owner may pay instead, the dialog offers that before this is read.
  if (error instanceof MetaTransactionError && payInstead(error)) return NOT_COVERED;
  if (error instanceof MetaTransactionError && relayRejectsCall(error)) return relaysOnly ? NOT_COVERED : `${CANT_COMPLETE} Nothing was sent.`;
  if (declined(error)) return "The request was declined. Nothing was sent.";
  if (isTxPending(error)) return "The transaction is still pending. It may still complete; check again before trying anything else.";
  if (isTxReverted(error)) return "The transaction was reverted on chain. Nothing changed.";
  if (isWrongNetworkError(error)) return (error as Error).message;
  if (noFundsForFee(error)) return "Your wallet doesn't have enough funds for the network fee. Nothing was sent.";
  return (error as Error)?.message || "Something went wrong.";
}

/** `writeFailureText`, only when it tells its owner what to do before another try: null for any other failure. */
export function nextStepText(error: unknown, relaysOnly = false): string | null {
  const says = !!relayLimitText(error) || isWrongNetworkError(error) || noFundsForFee(error) || (isShopApiError(error) && error.code === "signInRequired");
  return says ? writeFailureText(error, relaysOnly) : null;
}

export function WriteStatus({ state }: { state: WriteState }) {
  const inApp = useSignsInApp();
  const relaysOnly = useRelaysOnly();
  if (state.kind === "idle") return null;
  if (state.kind === "working")
    return (
      <p className="mk-write mk-write--working" role="status" aria-live="polite">
        <Spinner variant="light" size={16} aria-hidden /> {state.label}
      </p>
    );
  if (state.kind === "done") return <Alert className="mk-write" tone="success">{state.label}</Alert>;
  return (
    <Alert className="mk-write" tone={mayStillComplete(state.error) ? "warning" : "error"} role="alert">
      {inApp && state.error instanceof WalletAccountChangedError ? SIGN_IN_CHANGED : writeFailureText(state.error, relaysOnly)}
    </Alert>
  );
}

/**
 * How the account signs, as a failure report names it, by the wallet kind the Shop's copy follows
 * (`@shop/checkout/lib/wallet-kind`): a browser wallet that confirms each action (web3), or the in-app signer (web2).
 */
export function useShopAccountKind(): ShopAccountKind {
  const walletKind = useShopWallet().host?.walletKind;
  return showsWalletConfirmations(walletKind) ? "web3" : walletKind ? "web2" : "unknown";
}

/** What another sign-in reads while the one before it still waits for a write. */
export const LAST_REQUEST = "Finishing the last request…";

/**
 * A screen's wallet write. Each `run` is the user's confirmation, with a review token of its own (`@shop/model/review`)
 * that the action hands to every wallet or relay call it makes; it is revoked when the screen goes, so a write the wallet
 * still holds then goes no further. `exit`: its owner was warned of an earlier one, and tries again. `ended` revokes it sooner, for a screen that stays but no longer offers the write; it
 * isn't live again if that is undone. `report` names the action, and its chain when it has one: a failed run is sent with
 * its category (`failureReport`), and ends the same way whether or not that report works.
 */
export function useWrite(ended = false, report?: { flow: ShopFlow; chainId?: number }) {
  const signIn = useSignInNow();
  const [written, setWritten] = useState<{ state: WriteState; signIn: number }>({ state: { kind: "idle" }, signIn });
  const attempts = useReviewAttempts(ended);
  const accountKind = useShopAccountKind();
  const run = async (label: string, doneLabel: string, action: (progress: (label: string) => void, review: ReviewToken) => Promise<string | null | void>, exit?: Exit) => {
    const by = signInNow();
    const setState = (state: WriteState) => setWritten({ state, signIn: by });
    setState({ kind: "working", label });
    try {
      const hash = await action((next) => setState({ kind: "working", label: next }), attempts.begin(exit));
      setState({ kind: "done", hash: hash ?? null, label: doneLabel });
      return true;
    } catch (error) {
      setState({ kind: "failed", error });
      try {
        if (report) void reportShopFailure({ ...report, error, account: accountKind });
      } catch {}
      return false;
    }
  };
  const setState = (state: WriteState) => setWritten({ state, signIn: signInNow() });
  // What it said was for the sign-in that began it: another one, which may have no wallet, only sees that it goes on.
  const shown: WriteState = written.signIn === signIn ? written.state : written.state.kind === "working" ? { kind: "working", label: LAST_REQUEST } : { kind: "idle" };
  return { state: shown, run, fail: (error: unknown) => setState({ kind: "failed", error }), reset: () => setState({ kind: "idle" }), busy: shown.kind === "working" };
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

export function shortAddr(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}
