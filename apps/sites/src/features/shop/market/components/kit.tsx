// The small pieces every seller and marketplace page shares, on the shared atoms and the Shop's wallet seam:
// a query client when the host has none, the connected wallet's EIP-1193 provider, the sign-in gate,
// exact MANA amounts, the outage explanation for a route whose index has not caught up, the wrong-network
// notice (switching only on the owner's click), and the progress of a wallet write.

import { relayLimitText, relayWaitText } from "@shop/checkout/lib/errors";
import { MetaTransactionError } from "../lib/metaTx";
import type { ReviewToken } from "@shop/model/review";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";

import { hashKey, QueryClient, QueryClientContext, QueryClientProvider, useQueryClient, type Query, type QueryKey, type UseInfiniteQueryResult } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useState, type ReactNode } from "react";

import { Alert, Button, EmptyState, ManaAmount as SharedManaAmount, Spinner } from "@dcl/one-ui";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { chainLabel, isPolygon } from "@shop/model/chain";
import { formatMana, type ManaWei } from "@shop/model/money";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { marketplaceSession } from "@shop/market/access-rule";
import { isWrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { showsWalletConfirmations } from "@shop/checkout/lib/wallet-kind";
import { dataUnavailable } from "@shop/market/lib/api";
import { declined, isTxPending, isTxReverted, WalletAccountChangedError } from "../lib/tx";
import { reportShopFailure, type ShopAccountKind, type ShopFlow } from "../lib/failureReport";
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

/** Whether the host signs with the in-app signer (an email account's): nobody is asked to confirm, so no copy says so. */
export function useSignsInApp(): boolean {
  return useShopWallet().host?.walletKind === "managed";
}

/**
 * Whether the account's writes go through the relay only (`marketplaceSession`'s web2): they never fall back to a
 * transaction the wallet sends and pays for. A browser wallet the session can't vouch for is one too, and still asks.
 */
export function useRelaysOnly(): boolean {
  const wallet = useShopWallet();
  return marketplaceSession(wallet.session, wallet.host?.web3Usable !== false).kind === "web2";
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

/** Seller writes need a wallet that can sign: a web2 session is told how to connect one (never offered credits). */
export function WalletRequired({ what }: { what: string }) {
  const { host, account } = useShopWallet();
  return (
    <Alert
      tone="warning"
      data-testid="shop-wallet-required"
      actions={host?.onConnectWallet ? <Button size="sm" onClick={() => host.onConnectWallet?.()}>Connect a wallet</Button> : undefined}
    >
      {what} needs a web3 wallet to sign{account ? ` for ${account.slice(0, 6)}…${account.slice(-4)}` : ""}.
    </Alert>
  );
}

/**
 * What stands in for a write's form when it cannot sign for the signed-in account; null when it can. A write signs with the
 * wallet's CURRENT account, so it only proceeds when that is the signed-in account: a web2 session is told to connect a
 * wallet, and a wallet moved to another account is an explicit switch (sign in again as it, or move the wallet back), never a
 * silent signature for someone else.
 */
export function useWalletBlock(what: string, { managed = false }: { managed?: boolean } = {}): ReactNode | null {
  const wallet = useShopWallet();
  const provider = useShopProvider({ managed });
  if (!provider) return <WalletRequired what={what} />;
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

/** `valueClassName`: styles the figure alone, such as a price that wraps. */
export function ManaAmount({ wei, network = "polygon", className, valueClassName, decimals }: { wei: bigint; network?: "polygon" | "ethereum"; className?: string; valueClassName?: string; decimals?: number }) {
  return (
    <SharedManaAmount
      className={`mk-mana${className ? ` ${className}` : ""}`}
      valueClassName={valueClassName}
      amount={formatMana(wei as ManaWei, { group: true, decimals })}
      network={network}
      iconSize={14}
    />
  );
}

export function manaNetworkOf(chainId: number): "polygon" | "ethereum" {
  return isPolygon(chainId) ? "polygon" : "ethereum";
}

const SOURCE_TEXT: Record<string, string> = {
  "nft-indexer": "the NFT index",
  "trade-events": "the trade events index",
  coupons: "the coupons index",
  "catalyrst-fed": "federation",
};

type Pages = Pick<UseInfiniteQueryResult, "fetchStatus" | "isRefetchError" | "isFetchingNextPage" | "isFetchNextPageError" | "fetchNextPage" | "refetch">;

/**
 * The lists whose next page was asked for, and what it waits for: the pages shown, read again first (`pages`), or its own request
 * (`request`). A press stays with its list until that request ends, also while another list is shown, or none.
 */
const pressed = new WeakMap<Query, "pages" | "request">();

/**
 * The next page of the list under `queryKey`: whether it is on its way, whether it failed (the list keeps what it shows, with
 * the failure after it), and how to ask for it. Asked for while the pages shown are read again, it waits for them: it would
 * take that read's place. When their last read failed they are read again first, as a page after them would count them as just
 * read. Called beside the query, so that both are of the same render.
 */
export function useNextPage(queryKey: QueryKey, { fetchStatus, isRefetchError, isFetchingNextPage, isFetchNextPageError, fetchNextPage, refetch }: Pages) {
  const client = useQueryClient();
  const list = client.getQueryCache().get(hashKey(queryKey)) as Query;
  const [step, setStep] = useState<"none" | "asked" | "reread" | "failed">(() => (pressed.get(list) === "pages" ? "asked" : "none"));
  // Another list has its own press, or none.
  const [shown, setShown] = useState(list);
  if (shown !== list) {
    setShown(list);
    setStep(pressed.get(list) === "pages" ? "asked" : "none");
  }
  // Once the list is read again by itself, that failure is over: another one is not of a page asked for.
  if (step === "failed" && !isRefetchError) setStep("none");
  // One asked for offline waits for a connection in the list's own query, which isn't fetching then. So may the list alone, read
  // again: only the press tells them apart.
  const waits = fetchStatus === "paused" && pressed.get(list) === "request";
  // Decided once drawn, not in the press: a read that has just begun may not be on the page yet. One paused offline hasn't ended.
  useEffect(() => {
    if (step === "none" || step === "failed" || fetchStatus !== "idle") return;
    if (!isRefetchError) {
      // Its request says the rest: it has begun, or waits for a connection, by the next render.
      setStep("none");
      pressed.set(list, "request");
      void fetchNextPage().finally(() => pressed.delete(list));
    } else if (step === "asked") {
      setStep("reread");
      void refetch();
    } else {
      setStep("failed");
      pressed.delete(list);
    }
  }, [step, list, fetchStatus, isRefetchError, fetchNextPage, refetch]);
  const loading = step === "asked" || step === "reread" || waits || isFetchingNextPage;
  const load = () => {
    pressed.set(list, "pages");
    setStep("asked");
  };
  return { loading, failed: !loading && (isFetchNextPageError || (step === "failed" && isRefetchError)), load };
}

/** A read failed: a 503 unavailable envelope names what is catching up; anything else is a plain error with retry. */
export function LoadFailure({ error, what, onRetry }: { error: unknown; what: string; onRetry?: () => void }) {
  const outage = dataUnavailable(error);
  // Inside the sentence it starts in lower case; LAND and NAMEs keep theirs.
  const named = what.charAt(0).toLowerCase() + what.slice(1);
  return (
    <Alert tone={outage ? "warning" : "error"} role="alert" data-testid={outage ? "shop-outage" : "shop-error"} actions={onRetry ? <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button> : undefined}>
      {outage
        ? `We can't load ${named} on this node right now: ${SOURCE_TEXT[outage.source] ?? outage.source} is still catching up. Nothing is missing from your account; try again later.`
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
const unanswered = (error: unknown): error is MetaTransactionError => error instanceof MetaTransactionError && !error.notSent;
const mayStillComplete = (error: unknown): boolean => unanswered(error) || isTxPending(error) || isTxPending((error as { cause?: unknown } | null)?.cause);

/** What a failed write means to its owner: declined, still pending, reverted, wrong network, or an error. */
export function writeFailureText(error: unknown): string {
  if (unanswered(error)) {
    return ["We couldn't confirm whether the transaction went through. Check your wallet before trying again.", relayWaitText(error)].filter(Boolean).join(" ");
  }
  const limit = relayLimitText(error);
  if (limit) return limit;
  if (declined(error)) return "You declined in your wallet. Nothing was sent.";
  if (isTxPending(error)) return "The transaction is still pending. It may still complete; check again before trying anything else.";
  if (isTxReverted(error)) return "The transaction was reverted on chain. Nothing changed.";
  if (isWrongNetworkError(error)) return (error as Error).message;
  return (error as Error)?.message || "Something went wrong.";
}

/** What an email account reads when its sign-in changed under a write: it has no wallet to switch. */
export const SIGN_IN_CHANGED = "Your sign-in changed before this was sent, so it wasn't. Try again.";

export function WriteStatus({ state }: { state: WriteState }) {
  const inApp = useSignsInApp();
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
      {inApp && state.error instanceof WalletAccountChangedError ? SIGN_IN_CHANGED : writeFailureText(state.error)}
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

/**
 * A screen's wallet write. Each `run` is the user's confirmation, with a review token of its own (`@shop/model/review`)
 * that the action hands to every wallet or relay call it makes; it is revoked when the screen goes, so a write the wallet
 * still holds then goes no further. `ended` revokes it sooner, for a screen that stays but no longer offers the write; it
 * isn't live again if that is undone. `report` names the action, and its chain when it has one: a failed run is sent with
 * its category (`failureReport`), and ends the same way whether or not that report works.
 */
export function useWrite(ended = false, report?: { flow: ShopFlow; chainId?: number }) {
  const [state, setState] = useState<WriteState>({ kind: "idle" });
  const attempts = useReviewAttempts(ended);
  const accountKind = useShopAccountKind();
  const run = async (label: string, doneLabel: string, action: (progress: (label: string) => void, review: ReviewToken) => Promise<string | null | void>) => {
    setState({ kind: "working", label });
    try {
      const hash = await action((next) => setState({ kind: "working", label: next }), attempts.begin());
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
  return { state, run, reset: () => setState({ kind: "idle" }), busy: state.kind === "working" };
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

export function shortAddr(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}
