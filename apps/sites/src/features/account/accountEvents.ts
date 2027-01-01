/**
 * The Account pages' events, sent to the Sites Segment source with the names the account site has always sent.
 * The member's wallet goes only as `userId`, never in a property; reporting never throws.
 */
import { useEffect } from "react";

import { lookupSession } from "@/core/lib/telemetry/page-view";
import { track, type TrackContext } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";
import { magicSigningKeyFor } from "@/data/lib/auth/magic-session";

import { ACCOUNT_COPY } from "./copy";

type Session = () => Promise<{ sid: string; userId?: string } | null>;

/** The Sites-source context once the session is known, or null when nothing may be sent. */
async function accountContext(session: Session): Promise<TrackContext | null> {
  try {
    const found = await session();
    if (!found) return null;
    const user = trackedUserDropped() ? "" : (found.userId ?? "");
    return { sid: found.sid, ...(user ? { userId: user } : {}) };
  } catch {
    return null;
  }
}

/** Runs `emit` with the context; a report never throws. */
async function send(context: Promise<TrackContext | null>, emit: (ctx: TrackContext) => void): Promise<void> {
  try {
    const ctx = await context;
    if (ctx) emit(ctx);
  } catch {
    // Dropped.
  }
}

/** A wallet card's Buy was pressed on `/account/wallets`. */
export function reportBuyManaOpened(session: Session = lookupSession): Promise<void> {
  return send(accountContext(session), (ctx) => track("Open BUY MANA modal", {}, ctx));
}

const DELETION_MESSAGES = new Set<string>(Object.values(ACCOUNT_COPY.magicDeletion));

/** The failure as the page words it; any other error's own text is not sent. */
function deletionErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return DELETION_MESSAGES.has(message) ? message : "Unknown error";
}

/** One deletion attempt's outcome, sent with the session its request was sent with. */
export type DeleteAccountReport = { succeeded(): Promise<void>; failed(error: unknown): Promise<void> };

/** Sends `Delete Account Request` for a confirmed deletion and returns the reporter of how it ended. */
export function reportDeleteAccountRequest(session: Session = lookupSession): DeleteAccountReport {
  // Read once: the sign-out that follows a deletion must not leave its outcome without the account.
  const context = accountContext(session);
  void send(context, (ctx) => track("Delete Account Request", {}, ctx));
  return {
    succeeded: () => send(context, (ctx) => track("Delete Account Success", {}, ctx)),
    failed: (error) => send(context, (ctx) => track("Delete Account Failure", { error: deletionErrorText(error) }, ctx)),
  };
}

/** The browser is on the Account pages: the Shop reports the same menu and card purchases under `/shop`. */
function onAccount(): boolean {
  try {
    const pathname = window.location.pathname.toLowerCase();
    return pathname === "/account" || pathname.startsWith("/account/");
  } catch {
    return false;
  }
}

/** Sends through `emit` only when the report was made on an Account page, whatever page is open once the session answers. */
function sendOnAccount(session: Session, emit: (ctx: TrackContext) => void): Promise<void> {
  return onAccount() ? send(accountContext(session), emit) : Promise.resolve();
}

function freshId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `m-${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  }
}

let menuOpening: string | undefined;
let connected: string | undefined;
const startedCardOrders = new Set<string>();
const endedCardOrders = new Set<string>();

/** Forgets the menu's opening, the wallet reported and the card orders reported (tests). */
export function resetAccountReportsForTests(): void {
  menuOpening = undefined;
  connected = undefined;
  startedCardOrders.clear();
  endedCardOrders.clear();
}

/** The top bar's account menu opened; `track_uuid` is one id per opening, carried by the clicks that follow it. */
export function reportMenuOpened(session: Session = lookupSession): Promise<void> {
  if (!onAccount()) return Promise.resolve();
  const opening = freshId();
  menuOpening = opening;
  return sendOnAccount(session, (ctx) => track("Unified Dropdown Menu Display", { track_uuid: opening }, ctx));
}

/** The menu's opening as each event names it; neither is sent before the menu was opened. */
function openingProps(): { item: { track_uuid?: string }; own: { trackingId?: string } } {
  return menuOpening ? { item: { track_uuid: menuOpening }, own: { trackingId: menuOpening } } : { item: {}, own: {} };
}

/** A link of the account menu, by the `type` its click has always been sent with. */
export type MenuOption = "profile" | "my_assets" | "account" | "marketplace_authorizations";

/** A link of the account menu followed. `url`: the path it leads to, with no wallet in it. */
export function reportMenuOptionClicked(option: MenuOption, url: string, session: Session = lookupSession): Promise<void> {
  const { item, own } = openingProps();
  return sendOnAccount(session, (ctx) => {
    track("Unified Dropdown Menu Item Click", { type: option, url, ...item }, ctx);
    if (option === "profile") track("profile", { url, ...own }, ctx);
    else if (option === "my_assets") track("my_assets", { url, ...own }, ctx);
    else if (option === "account") track("wallet", { url, ...own }, ctx);
    else track("settings", { url, ...own }, ctx);
  });
}

/** A MANA balance of the top bar clicked. `network`: the one that balance is on. */
export function reportMenuBalanceClicked(network: "ethereum" | "polygon", session: Session = lookupSession): Promise<void> {
  const { own } = openingProps();
  return sendOnAccount(session, (ctx) => {
    track("Unified Dropdown Menu Balance Click", { network: network === "polygon" ? "MATIC" : "ETHEREUM" }, ctx);
    track("balance", { ...own }, ctx);
  });
}

/** The top bar's Sign in pressed. */
export function reportMenuSignIn(session: Session = lookupSession): Promise<void> {
  const { item, own } = openingProps();
  return sendOnAccount(session, (ctx) => {
    track("Unified Dropdown Menu Item Click", { type: "sign_in", ...item }, ctx);
    track("sign_in", { ...own }, ctx);
  });
}

/** How long a sign-out waits for its report before going on without it. */
const SIGN_OUT_WAIT_MS = 1_000;

/** Reports the menu's sign-out while the account is still known, then runs `signOut`, which never waits long for it. */
export function reportMenuSignOutThen(signOut: () => void, session: Session = lookupSession): void {
  if (!onAccount()) {
    signOut();
    return;
  }
  let gone = false;
  const go = () => {
    if (gone) return;
    gone = true;
    signOut();
  };
  setTimeout(go, SIGN_OUT_WAIT_MS);
  const { item, own } = openingProps();
  void sendOnAccount(session, (ctx) => {
    track("Unified Dropdown Menu Item Click", { type: "sign_out", ...item }, ctx);
    track("sign_out", { ...own }, ctx);
    track("Unified Dropdown Menu Sign Out", { ...item }, ctx);
  }).finally(go);
}

/** `Connect Wallet` for the signed-in account, once per page load and account. Its address and network are not sent. */
export function reportWalletConnected(magic: boolean, session: Session = lookupSession): Promise<void> {
  return sendOnAccount(session, (ctx) => {
    if (!ctx.userId || connected === ctx.userId) return;
    connected = ctx.userId;
    if (magic) track("Connect Wallet", { providerType: "magic" }, ctx);
    else track("Connect Wallet", {}, ctx);
  });
}

/** Reports the wallet the Account pages are signed in with. `address`: null while nobody is signed in. */
export function useWalletConnectedReport(address: string | null): void {
  useEffect(() => {
    if (address) void reportWalletConnected(Boolean(magicSigningKeyFor(address)));
  }, [address]);
}

type CardOrder = { id: string; network: "ethereum" | "polygon" };

function gatewayNetwork(network: "ethereum" | "polygon"): "MATIC" | "ETHEREUM" {
  return network === "polygon" ? "MATIC" : "ETHEREUM";
}

/** A card purchase of MANA named its order, once per order. `network`: the one it was opened on. */
export function reportManaPurchaseStarted(order: CardOrder, session: Session = lookupSession): Promise<void> {
  if (!onAccount() || startedCardOrders.has(order.id)) return Promise.resolve();
  startedCardOrders.add(order.id);
  return sendOnAccount(session, (ctx) => track("Purchase Started", { id: order.id, network: gatewayNetwork(order.network), status: "pending", gateway: "transak" }, ctx));
}

/** How a card order of MANA ended, once per order; any other outcome sends nothing. `network`: where the MANA was headed. */
export function reportManaPurchaseEnded(outcome: string, order: CardOrder & { amount: number | null; txHash: string | null }, session: Session = lookupSession): Promise<void> {
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "cancelled" && outcome !== "refunded") return Promise.resolve();
  if (!onAccount() || endedCardOrders.has(order.id)) return Promise.resolve();
  endedCardOrders.add(order.id);
  const purchase = { id: order.id, amount: order.amount, network: gatewayNetwork(order.network), gateway: "transak", txHash: order.txHash };
  return sendOnAccount(session, (ctx) => {
    if (outcome === "completed") track("Purchase Complete", { ...purchase, status: "complete" }, ctx);
    else if (outcome === "failed") track("Purchase Failed", { ...purchase, status: "failed" }, ctx);
    else if (outcome === "cancelled") track("Purchase Cancelled", { ...purchase, status: "cancelled" }, ctx);
    else track("Purchase Refunded", { ...purchase, status: "refunded" }, ctx);
  });
}
