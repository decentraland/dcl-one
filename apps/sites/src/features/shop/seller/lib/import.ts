// from: shop@94584a5c:app/src/lib/import.ts
// "Import your listings": bring a creator's classic (MANA-priced) listings of their own collections into
// the Shop as credit-buyable, USD-pegged primary listings. RESTRICTED to eligible primary inventory
// (SHOP.md; src/shop/policy.rs refuses `CreditListing` for anything else): a secondary token the seller
// owns is never re-listed for credits here. Its existing order stays what it is: a MANA listing, and a
// USD-pegged resale order keeps settling in MANA at a current quote. The refusal comes BEFORE the old
// listing is cancelled, so a refused import never leaves an item unlisted.

import { wasRefusedBeforeWallet } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { frozenCopy } from "@shop/market/lib/intentProvider";
import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { isShopApiError, raisedBeforeTransport } from "@shop/api/client";
import { type ShopClient } from "@shop/api/shop";
import type { ImportableListing } from "@catalyst-api/market/ImportableListing";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { sameAddress } from "@shop/model/address";
import { manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { CENTS_PER_CREDIT } from "@shop/model/money";
import {
  cancelTrade,
  GaslessCancelFailedError,
  createPrimaryUsdPeggedListing,
  ensureMinter,
  fetchTrade,
  hasApproval,
  isMarketplaceMinter,
  postTrade,
  signedBySigner,
  TRADE_ASSET,
  TradeNotFoundError,
  type Trade,
  type TradeCreation,
} from "../../market/lib/trades";
import { declined, TxRevertedError, type WaitOptions } from "../../market/lib/tx";
import { relayRefused } from "../../market/purchase/outcome";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

/** How long an imported listing stays up: six months from the seller's confirmation. */
export const IMPORTED_LISTING_TERM_MS = 1000 * 60 * 60 * 24 * 182;

export type ImportItem = Omit<ImportableListing, "listingType"> & {
  listingType: "primary" | "secondary";
  /** The server's credit quote for the old MANA price, as a starting point; null when it could not quote. */
  suggestedCredits: number | null;
};

/** Why an owned token has no credit import: it is a resale, MANA-only by the payment rule. */
export class ImportRestrictedError extends Error {
  override name = "ImportRestrictedError";
  constructor() {
    super("Only your own creations can be listed for Credits. A token you own is a resale and keeps its MANA listing.");
  }
}

/**
 * Upstream `fetchImportable`: the seller's old listings split into creations (primary, importable for
 * credits) and owned tokens (secondary, shown as staying in MANA). Suggested prices come from the server's
 * credit quote of the old MANA amount, rounded up like any quote; a failed quote leaves them null.
 */
export async function fetchImportable(seller: string, c: ShopClient = shopClient()): Promise<{ creations: ImportItem[]; owned: ImportItem[] }> {
  const { data } = await c.catalog.importable({ seller: seller.toLowerCase() });
  const listings = data ?? [];
  if (listings.length === 0) return { creations: [], owned: [] };
  const primary = listings.filter((l) => l.listingType === "primary");
  let quotes: (string | null)[] = [];
  if (primary.length > 0) {
    try {
      quotes = (await c.credits.quotes({ amounts: primary.map((l) => l.manaWei) })).amounts;
    } catch {
      quotes = [];
    }
  }
  const creations = primary.map((l, i): ImportItem => {
    const credits = quotes[i] == null ? null : Number(quotes[i]);
    return { ...l, listingType: "primary", suggestedCredits: credits !== null && Number.isSafeInteger(credits) && credits > 0 ? credits : null };
  });
  const owned = listings.filter((l) => l.listingType !== "primary").map((l): ImportItem => ({ ...l, listingType: "secondary", suggestedCredits: null }));
  return { creations, owned };
}

/** What an import is doing right now, so the UI can say which wallet prompt or wait it is in. */
export type ImportPhase =
  | { step: "cancelling" }
  | { step: "confirming-cancel" }
  | { step: "authorising" }
  | { step: "signing" }
  | { step: "publishing" }
  | { step: "indexing"; attempt: number; of: number };

const CLEAR_RETRY_DELAYS_MS = [3000, 3000, 4000, 5000, 6000, 8000, 8000];

export function legacyConflict(error: unknown): boolean {
  return isShopApiError(error) && error.status === 409 && error.code === "legacy_order_open";
}

/**
 * The Shop's own word that it took no listing: it read the signed one and refused it. Not a 409, which it also answers for a
 * signature it already holds, nor what a gateway answers for it.
 */
export function listingRefused(error: unknown): boolean {
  if (raisedBeforeTransport(error)) return true;
  return isShopApiError(error) && [400, 401, 403].includes(error.status) && (error.body as { ok?: unknown } | null)?.ok === false;
}

export type CancelledOrder = { id: string; marketplaceAddress: string };

/**
 * The Shop's node can trail a confirmed cancellation. Only that exact order can be stale: the one given, or one of those the
 * page saw cancelled.
 */
export function cancelledOrderConflict(error: unknown, cancelled?: CancelledOrder | ((orderId: string) => boolean)): boolean {
  if (!cancelled || !isShopApiError(error) || !legacyConflict(error)) return false;
  const body = error.body as { ok?: unknown; legacyOrder?: { orderId?: unknown; marketplaceAddress?: unknown } } | null;
  const order = body?.legacyOrder;
  return body?.ok === false && typeof order?.orderId === "string" && typeof order.marketplaceAddress === "string"
    && /^0x[0-9a-f]{64}$/i.test(order.orderId)
    && (typeof cancelled === "function" ? cancelled(order.orderId) : order.orderId.toLowerCase() === cancelled.id.toLowerCase() && sameAddress(order.marketplaceAddress, cancelled.marketplaceAddress));
}

function stillOnSale(e: unknown): boolean {
  if (isShopApiError(e) && e.status === 409) return !legacyConflict(e);
  return /already an open order|status code 409/i.test((e as Error)?.message ?? "");
}

/**
 * Upstream `postListingWithRetry`: after the old listing is cancelled the indexer clears the item's "on sale"
 * flag a few seconds later, so the first POST can 409. Retry ONLY the POST (never re-sign) on that conflict.
 * `review` is the seller's confirmation: read right before every POST, retries included, so a review that ended
 * during a wait publishes nothing more. A listing the Shop accepted is returned, to be
 * tracked, whatever the review does after. `signal` ends the wait: an unmounted modal must not publish later.
 */
export async function postListingWithRetry(
  trade: TradeCreation,
  opts: { review: ReviewToken; cancelledOrder?: Parameters<typeof cancelledOrderConflict>[1]; onPhase?: (phase: ImportPhase) => void; signal?: AbortSignal; post?: typeof postTrade; sleep?: (ms: number) => Promise<void> },
): Promise<Trade> {
  const post = opts.post ?? postTrade;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve, reject) => {
        const id = setTimeout(resolve, ms);
        opts.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(id);
            reject(opts.signal?.reason instanceof Error ? opts.signal.reason : new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }));
  for (let attempt = 0; ; attempt++) {
    opts.signal?.throwIfAborted();
    assertReviewLive(opts.review);
    try {
      opts.onPhase?.(attempt === 0 ? { step: "publishing" } : { step: "indexing", attempt, of: CLEAR_RETRY_DELAYS_MS.length });
      // Accepted: returned to be tracked, whatever the signal or the review does after.
      return await post(trade, { review: opts.review });
    } catch (e) {
      // Allow one retry after three seconds for a node that still sees the order just removed.
      if (legacyConflict(e)) {
        if (attempt !== 0 || !cancelledOrderConflict(e, opts.cancelledOrder)) throw e;
      } else if (!stillOnSale(e) || attempt >= CLEAR_RETRY_DELAYS_MS.length) throw e;
      await sleep(CLEAR_RETRY_DELAYS_MS[attempt]!);
      // No new POST was sent during the wait. Keep the known refusal if the review ended.
      if (legacyConflict(e) && !opts.review.live()) throw e;
    }
  }
}

/**
 * What is known of an old listing's cancellation while it is sent. `may-be-sent`: the wallet signed it or was asked to send it,
 * so from here a lost answer proves nothing. `not-sent`: it can't have taken effect. `confirmed`: it is down.
 */
export type CancellationStep = "may-be-sent" | "not-sent" | "confirmed";

/** `provider`, unchanged in what it is asked and answers, telling what that says of a cancellation sent through it. */
function watched(provider: Eip1193Provider, on: (step: CancellationStep) => void): { provider: Eip1193Provider; onPosted(): void; ended(e: unknown): void } {
  let signatures = 0;
  let sends = 0;
  let posted = false;
  const request: Eip1193Provider["request"] = async (args) => {
    if (args.method === "eth_sendTransaction") {
      // The wallet sends this one itself, so it counts from the moment it is asked.
      sends += 1;
      on("may-be-sent");
      try {
        return await provider.request(args);
      } catch (e) {
        // The wallet's own answer to this very request, or this page's before the wallet got it, with no signature out:
        // nothing was sent.
        if (signatures === 0 && sends === 1 && (declined(e) || wasRefusedBeforeWallet(e))) on("not-sent");
        throw e;
      }
    }
    const answer = await provider.request(args);
    if (args.method === "eth_signTypedData_v4") {
      signatures += 1;
      on("may-be-sent");
    }
    return answer;
  };
  return {
    onPosted: () => void (posted = true),
    provider: new Proxy(provider, {
      get(target, key, receiver) {
        if (key === "request") return request;
        const value = Reflect.get(target, key, receiver) as unknown;
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    }),
    // Of the only one there was: a receipt that says it reverted, a signature the relay was never handed, or the relay's word
    // that it sent nothing. Any other error says nothing of what went out.
    ended(e) {
      if (signatures + sends !== 1) return;
      if (e instanceof TxRevertedError || (signatures === 1 && (!posted || relayRefused(e)))) on("not-sent");
    },
  };
}

/** What a creator is told when the old listing read back is not the one the import showed. Nothing was asked of anyone. */
export const OLD_LISTING_CHANGED_MESSAGE = "This listing changed since you opened this, so nothing was changed. Close and open it again to see it as it is now.";

export class OldListingChangedError extends Error {
  override name = "OldListingChangedError";
  constructor() {
    super(OLD_LISTING_CHANGED_MESSAGE);
  }
}

/**
 * Whether `old`, the listing read back for the import's row, is that row: the same trade, chain and registered marketplace,
 * a classic order of the row's collection item, paid with the row's MANA. Nothing binds a cancellation to the row
 * otherwise, and an email account's in-app signer asks nobody before it signs one. (Its signer is checked by
 * `cancelTrade`, before it signs anything.)
 */
function isTheRow(old: Trade, item: ImportItem): boolean {
  const [sent, ...moreSent] = old.sent;
  const [received, ...moreReceived] = old.received;
  if (!sent || !received || moreSent.length || moreReceived.length) return false;
  if (old.id !== item.oldTradeId || old.chainId !== item.chainId || old.type !== "public_item_order") return false;
  if (!marketplaceForTrade({ contract: old.contract, chainId: old.chainId })) return false;
  if (sent.assetType !== TRADE_ASSET.COLLECTION_ITEM || !sameAddress(sent.contractAddress, item.contractAddress)) return false;
  if (item.itemId === null || BigInt(sent.itemId) !== BigInt(item.itemId)) return false;
  return received.assetType === TRADE_ASSET.ERC20 && sameAddress(received.contractAddress, manaToken(old.chainId).address) && BigInt(received.amount) === BigInt(item.manaWei);
}

/**
 * An email account's import row, prepared as the dialog opens, before anything is confirmed: the old listing read by the
 * row's id (never another in its place), matched to exactly the row (`isTheRow`), on Polygon, signed by `account` for the
 * marketplace it names (its signature recovered under that deployment), frozen. Its in-app signer then cancels only that
 * order. Throws `OldListingChangedError` when it isn't the row, and when it is gone: a missing listing is never taken as
 * down. Any other failure is the read's own, to read again.
 */
export async function prepareImportRow(item: ImportItem, account: string): Promise<Trade> {
  if (item.listingType !== "primary" || !item.itemId) throw new ImportRestrictedError();
  let old: Trade;
  try {
    old = await fetchTrade(item.oldTradeId);
  } catch (e) {
    if (e instanceof TradeNotFoundError) throw new OldListingChangedError();
    throw e;
  }
  if (!isPolygon(old.chainId) || !isTheRow(old, item) || !sameAddress(old.signer, account) || !(await signedBySigner(old))) throw new OldListingChangedError();
  return frozenCopy(old);
}

/** The old listing was taken down but the new one did not post: the item is now unlisted. */
/** What a creator is told when the old listing is gone but the Shop listing failed. */
export const RELIST_FAILED_MESSAGE = "Your old listing was removed, but listing it in the Shop failed. List it again from My Store.";

export class RelistFailedError extends Error {
  override name = "RelistFailedError";
  constructor(readonly original: unknown) {
    super(RELIST_FAILED_MESSAGE);
  }
}

/**
 * Upstream `countConfirmations`: two wallet prompts per item (the cancel, the signature) plus one per
 * collection whose mint right is not granted yet. Null when a read fails: a wrong number is worse than none.
 */
export async function countConfirmations(
  items: readonly ImportItem[],
  owner: string,
  reads: { isMinter?: typeof isMarketplaceMinter; approved?: typeof hasApproval } = {},
): Promise<{ perItem: number; approvals: number; total: number } | null> {
  const PER_ITEM = 2;
  try {
    const byCollection = new Map<string, ImportItem>();
    for (const item of items) {
      const key = `${item.contractAddress.toLowerCase()}:${item.listingType}:${item.chainId}`;
      if (!byCollection.has(key)) byCollection.set(key, item);
    }
    const granted = await Promise.all(
      [...byCollection.values()].map((item) =>
        item.listingType === "primary"
          ? (reads.isMinter ?? isMarketplaceMinter)({ contractAddress: item.contractAddress, chainId: item.chainId as ChainId })
          : (reads.approved ?? hasApproval)({ contractAddress: item.contractAddress, chainId: item.chainId as ChainId, owner }),
      ),
    );
    const approvals = granted.filter((ok) => !ok).length;
    return { perItem: PER_ITEM, approvals, total: items.length * PER_ITEM + approvals };
  } catch {
    return null;
  }
}

/**
 * Upstream `importListing`, primary only: take the old MANA listing down (confirmed on chain), ensure the
 * marketplace may mint the collection, sign a USD-pegged COLLECTION_ITEM order at `priceCredits` (one credit
 * is ten US cents) for the remaining supply, and post it. `cancelOld: false` skips a cancel already done.
 */
export async function importListing(
  item: ImportItem,
  priceCredits: number,
  opts: {
    provider: Eip1193Provider;
    /** The seller's confirmation (`@shop/model/review`): read right before each wallet or relay action. */
    review: ReviewToken;
    /** The account that confirmed it: a wallet on another one allows nothing and signs no listing. */
    account?: string;
    cancelOld?: boolean;
    /** The old listing comes down through the relay only, never from the wallet: an email account's in-app signer pays no fee. */
    relayOnly?: boolean;
    /** When the listing expires, as the seller confirmed it; six months from signing when not given. */
    expiresAtMs?: number;
    onPhase?: (phase: ImportPhase) => void;
    /** What is known of the old listing's cancellation, as it happens. */
    onCancellation?: (step: CancellationStep) => void;
    /** The step that its creator chose to send from the wallet and pay the fee of. Without it only the relay sends on Polygon. */
    paid?: "cancellation" | "approval";
    /**
     * An email account's old listing as prepared (`prepareImportRow`): cancelled as it is, never read again, through
     * `provider`, bound to that one cancellation. `opts.provider` is bound to the new listing alone.
     */
    prepared?: { trade: Trade; provider: Eip1193Provider };
    /**
     * What a browser wallet's cancellation is asked through: the wallet itself, since `provider` is bound to the new listing
     * alone and would report the cancellation as a mismatch. `provider` when not given.
     */
    wallet?: Eip1193Provider;
    now?: () => number;
    wait?: WaitOptions;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<Trade> {
  if (item.listingType !== "primary" || !item.itemId) throw new ImportRestrictedError();
  if (!Number.isSafeInteger(priceCredits) || priceCredits < 1) throw new RangeError("A price is a whole number of Credits, at least 1");
  const chainId = item.chainId as ChainId;
  // The relay sends only on Polygon: anywhere else the cancellation would be the wallet's to send, and pay for.
  if (opts.relayOnly && !isPolygon(chainId)) throw new Error("Moving a listing in with no fee works only on Polygon.");
  let removedOld = false;
  if (opts.cancelOld !== false) {
    const old = opts.prepared
      ? opts.prepared.trade
      : await fetchTrade(item.oldTradeId).catch((e: unknown) => {
          if (e instanceof TradeNotFoundError) return null;
          throw e;
        });
    if (old && !isTheRow(old, item)) throw new OldListingChangedError();
    if (old) {
      opts.onPhase?.({ step: "cancelling" });
      // Watched outside the cancellation's own binding: what it tells is what the bound signer did.
      const watch = watched(opts.prepared?.provider ?? opts.wallet ?? opts.provider, (step) => opts.onCancellation?.(step));
      const cancelled = cancelTrade({ provider: watch.provider, review: opts.review, trade: old, mode: opts.paid === "cancellation" ? "direct" : "gasless-only", wait: opts.wait, onPosted: watch.onPosted });
      opts.onPhase?.({ step: "confirming-cancel" });
      try {
        await cancelled;
      } catch (e) {
        // A relayed cancellation wraps what happened to it, which may still say that nothing went out.
        watch.ended(e instanceof GaslessCancelFailedError ? e.original : e);
        throw e;
      }
      removedOld = true;
      opts.onCancellation?.("confirmed");
    }
  }
  try {
    opts.onPhase?.({ step: "authorising" });
    await ensureMinter({ provider: opts.provider, review: opts.review, account: opts.account, contractAddress: item.contractAddress, chainId, wait: opts.wait, paid: opts.paid === "approval" });
    opts.onPhase?.({ step: "signing" });
    const now = (opts.now ?? Date.now)();
    const trade = await createPrimaryUsdPeggedListing(
      {
        provider: opts.provider,
        review: opts.review,
        account: opts.account,
        item: { contractAddress: item.contractAddress, itemId: item.itemId, chainId },
        usdCents: priceCredits * CENTS_PER_CREDIT,
        uses: item.available,
        expiresAtMs: opts.expiresAtMs ?? now + IMPORTED_LISTING_TERM_MS,
      },
      { now: () => now },
    );
    return await postListingWithRetry(trade, { review: opts.review, onPhase: opts.onPhase, sleep: opts.sleep });
  } catch (e) {
    if (removedOld) throw new RelistFailedError(e);
    throw e;
  }
}
