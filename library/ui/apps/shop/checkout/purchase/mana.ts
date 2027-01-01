// from: shop@94584a5c:app/src/lib/buy-mana.ts
// The MANA rails. MANA alone: marketplace.accept (or acceptWithCoupon) for listings and
// CollectionStore.buy for mints, paid from the buyer's MANA, relayed when possible and otherwise sent
// by the wallet (which must already be on the chain). Off the chain the relay runs calls on (an Ethereum sale), only a
// wallet that pays its own gas sends it, checked before its approval (chain/sender). Credits + MANA (only inside the MANA option of an
// eligible primary line): useCredits with a partial credit and the remainder pulled from the buyer's
// MANA by the CreditsManager. The allowance is checked first and sized to THIS purchase: a leftover
// smaller one would revert the settlement. The CreditsManager is never left an unlimited allowance:
// it is approved exactly the gap, and only when what it already has falls short of it.

import type { Hex } from "viem";
import { ReviewEndedError } from "@shop/model/review";

import type { ChainId } from "@shop/model/chain";
import { gaslessEnabled } from "../chain/config";
import { defaultSleep, minedThrough } from "../chain/rpc";
import { assertSender, offRelayChain, relayRuns } from "../chain/sender";
import { requireContracts } from "../chain/contracts";
import { deadline } from "../chain/manaEvidence";
import { GaslessUnavailableError, isGaslessUnavailable, isSignatureDeclined, provedNotSent, relayMetaTransaction, type MetaTxTarget, type SignedCall } from "../chain/metatx";
import { isRevertedTxError, isWalletRefusal, revertedTxHash, sendAndConfirm, TxPendingError, wasRefusedBeforeWallet } from "../chain/wallet";
import type { TxReceipt } from "../chain/rpc";
import {
  allowanceCovers,
  AuthorizationKind,
  ensureAuthorization,
  ExactGrantUnavailableError,
  getAuthorizationStatus,
  GrantCancelledError,
  GrantInProgressElsewhereError,
  underGrantLock,
  type ShopAuthorization,
} from "../lib/authorizations";
import {
  AllowanceShortError,
  assertDirectSaleClear,
  directAllowanceOnce,
  directGrantHold,
  DirectSaleHeldError,
  raiseDirectFloor,
  SaleAllowanceUnreadError,
} from "../lib/directGrant";
import { getMarketplaceForTrade } from "../lib/marketplace";
import { canPayGasItself } from "@shop/checkout/lib/wallet-kind";
import { buildGroupUseCreditsArgs, buyOneWithCredits, creditsManagerFor, groupPurchases, type AnyPurchase } from "./credits";
import { encodeMarketplaceCall, encodeStoreBuy, type ListingCoupon, type SignedTrade, type SpendableCredit, type StoreItemToBuy } from "./encoding";
import { buyOneGasless, isSettlementPending, waitForSettlement } from "./gasless";
import { assertCreditsHeld, feePayer, tooLowToRelay } from "./payFee";
import type { RailContext } from "./rail";
import { confirmMetaTx, isMetaTxPending } from "./tx-confirm";

export type MintToBuy = { item: StoreItemToBuy; chainId: ChainId };

export type PurchaseTarget = { kind: "trade"; trade: SignedTrade; coupon?: ListingCoupon } | { kind: "store"; mint: MintToBuy };

export function targetChainId(target: PurchaseTarget): ChainId {
  return target.kind === "trade" ? target.trade.chainId : target.mint.chainId;
}

/** The credits-rail purchase for a target (trade or mint). */
export function purchaseFor(target: PurchaseTarget, credits: SpendableCredit[], maxCreditedValue: string): AnyPurchase {
  return target.kind === "trade"
    ? { kind: "trade", trade: target.trade, coupon: target.coupon, credits, maxCreditedValue }
    : { kind: "store", item: target.mint.item, chainId: target.mint.chainId, credits, maxCreditedValue };
}

/** Who pulls the buyer's MANA: the marketplace or the store (MANA rail), the CreditsManager (combined). */
export function manaSpenderFor(rail: "mana" | "combined", target: PurchaseTarget): { spender: string; chainId: ChainId } {
  const chainId = targetChainId(target);
  const book = requireContracts(chainId);
  if (rail === "combined") {
    if (!book.creditsManager) throw new Error(`No CreditsManager on chain ${chainId}`);
    return { spender: book.creditsManager.address, chainId };
  }
  if (target.kind === "trade") {
    const market = getMarketplaceForTrade(target.trade);
    if (!market) throw new Error("The listing names no marketplace deployed on its chain");
    return { spender: market.address, chainId };
  }
  if (!book.collectionStore) throw new Error(`No CollectionStore on chain ${chainId}`);
  return { spender: book.collectionStore.address, chainId };
}

/** How many times, `DIRECT_LOCK_GAP_MS` apart, a sale off the relay's chain asks for its approval's lock (`sendDirect`). */
const DIRECT_LOCK_TRIES = 5;
const DIRECT_LOCK_GAP_MS = 50;

/** How many times, about a second apart, a sale off the relay's chain reads its allowance before it takes it for short. */
const DIRECT_ALLOWANCE_READS = 5;
const DIRECT_ALLOWANCE_GAP_MS = 1_000;

/**
 * Off the relay's chain the sale spends only what the buyer's wallet allowed at its step (`grantDirect`): read here and
 * never granted, so no second or wider approval follows the one the buyer gave. A node behind the one that answered the
 * approval's receipt may not show it yet, so it is read up to `DIRECT_ALLOWANCE_READS` times about a second apart, and
 * only read, each as of a block no older than the scope's floor (`directAllowanceOnce`): a node behind an approval or a
 * sale this browser saw confirmed answers no read. A record of the scope that can't be read stops it before any
 * (`DirectSaleHeldError`). Covered on any read (any read covers a sale of no MANA, as planning asks no approval for one), it
 * goes on. Otherwise nothing is bought: short on a read that answered, the approval
 * isn't in effect yet (`AllowanceShortError`); no read answered, nothing says it isn't (`SaleAllowanceUnreadError`). The
 * review is read before each read: ended, nothing more is read (`SaleCancelledError`).
 */
async function directAllowanceReady(ctx: RailContext, auth: ShopAuthorization, requiredWei: bigint | undefined): Promise<void> {
  // Only an explicit zero needs nothing; a requirement that is missing or negative is no requirement at all.
  if (requiredWei === undefined || requiredWei < 0n) throw new AllowanceShortError();
  const hold = directGrantHold(auth, ctx.buyer);
  if (hold.state === "unreadable") throw new DirectSaleHeldError(hold.reason);
  const sleep = ctx.wait?.sleep ?? ((ms: number) => defaultSleep(ms));
  let answered = false;
  for (let read = 0; read < DIRECT_ALLOWANCE_READS; read++) {
    if (read > 0) await sleep(DIRECT_ALLOWANCE_GAP_MS);
    if (!ctx.review.live()) throw new SaleCancelledError();
    const allowance = await directAllowanceOnce(auth, ctx.buyer, ctx.reader, hold.floor);
    if (allowance !== null && allowance >= requiredWei) return;
    if (allowance !== null) answered = true;
  }
  throw answered ? new AllowanceShortError() : new SaleAllowanceUnreadError();
}

/** The waits between the reads of a relayed sale's allowance. */
const RELAYED_ALLOWANCE_GAPS_MS = { answered: [1_000, 1_000, 1_000, 1_000], covered: [500, 1_000, 1_500, 2_000, 2_500, 3_500, 4_000] };
/** How long those reads go on: comfortably more than the few blocks a node may be behind the approval. */
const RELAYED_ALLOWANCE_WAIT_MS = 15_000;
/** How long each may take: the buyer's step stays busy meanwhile, so one that hangs can't hold it. */
const RELAYED_ALLOWANCE_READ_MS = 4_000;

/** How long the read as of a block has to answer before the one at "latest" starts beside it. */
const RELAYED_ALLOWANCE_ALONE_MS = 1_000;
/** How long it has in all, when the one at "latest" says short: a little less than the try, which takes that answer then. */
const RELAYED_ALLOWANCE_BESIDE_MS = RELAYED_ALLOWANCE_READ_MS - 100;

/**
 * One read of a relayed sale's allowance: as of the last block this page saw a transaction mined in, or later. When no node
 * answers that, it is read at "latest", which may come from a node still before the approval: `behind` says so. A read as of
 * a block is two requests in a row: once it has taken `RELAYED_ALLOWANCE_ALONE_MS`, the one at "latest" starts beside it. The
 * first of the two to answer is taken, but for one at "latest" that is short: it is only when the other says nothing in
 * `RELAYED_ALLOWANCE_BESIDE_MS`.
 */
async function readRelayedAllowance(ctx: RailContext, auth: ShopAuthorization, requiredWei: bigint | undefined): Promise<{ covered: boolean; behind: boolean }> {
  const mined = ctx.reader.callAt && ctx.reader.blockNumber ? minedThrough(auth.chainId) : undefined;
  const latest = async () => ({ covered: await getAuthorizationStatus(auth, ctx.buyer, requiredWei, ctx.reader, AbortSignal.timeout(RELAYED_ALLOWANCE_READ_MS)), behind: !!mined });
  if (!mined) return latest();
  const began = Date.now();
  const since = directAllowanceOnce(auth, ctx.buyer, ctx.reader, mined).then((allowance) => (allowance === null ? null : { covered: allowanceCovers(allowance, requiredWei), behind: false }));
  const soon = await deadline(since, RELAYED_ALLOWANCE_ALONE_MS).catch(() => null);
  if (soon) return soon;
  const other = latest();
  // Counted from the start of the try: a busy page may get here late.
  const beside = deadline(since, RELAYED_ALLOWANCE_BESIDE_MS - (Date.now() - began)).catch(() => null);
  return Promise.any([other.then(async (read) => (read.covered ? read : ((await beside) ?? read))), since.then((read) => read ?? other)]);
}

/**
 * Whether a relayed sale's allowance covers it. It is only read (`readRelayedAllowance`), again after each of
 * `RELAYED_ALLOWANCE_GAPS_MS` within `RELAYED_ALLOWANCE_WAIT_MS`: until a read covers it or, with `until` "answered", until
 * a node that isn't behind says it doesn't. Null when no read answered. The review is read before each
 * (`SaleCancelledError`).
 */
export async function relayedAllowanceCovers(ctx: RailContext, auth: ShopAuthorization, requiredWei: bigint | undefined, until: "answered" | "covered"): Promise<boolean | null> {
  const sleep = ctx.wait?.sleep ?? ((ms: number) => defaultSleep(ms));
  const now = ctx.wait?.now ?? Date.now;
  const end = now() + RELAYED_ALLOWANCE_WAIT_MS;
  let answer: boolean | null = null;
  for (const gap of [0, ...RELAYED_ALLOWANCE_GAPS_MS[until]]) {
    const left = end - now();
    if (left <= 0) break;
    if (gap > 0) await sleep(Math.min(gap, left));
    if (!ctx.review.live()) throw new SaleCancelledError();
    const read = await deadline(readRelayedAllowance(ctx, auth, requiredWei), RELAYED_ALLOWANCE_READ_MS).catch(() => null);
    if (read?.covered || (read && !read.behind && until === "answered")) return read.covered;
    answer = read?.covered ?? answer;
  }
  return answer;
}

function manaAuthorization(chainId: ChainId, spender: string): ShopAuthorization {
  return { kind: AuthorizationKind.Allowance, contractAddress: requireContracts(chainId).mana.address, spenderAddress: spender, chainId };
}

/**
 * A MANA sale off the relay's chain, from the buyer's wallet (`send`, given what to run right before the wallet is asked).
 * It runs under its approval's lock (`underGrantLock`, as `grantDirect`), from its allowance's reads (`directAllowanceReady`)
 * through its receipt, so no window of this browser hands the wallet a clearing of that approval meanwhile: it would take
 * an earlier nonce and leave the sale nothing to spend. Right before the wallet is asked, after the allowance, chain and
 * review checks, a clearing this browser holds, or a record of one it can't read, stops it (`assertDirectSaleClear`), and
 * so does a lock another window holds, or none to take (`DirectSaleHeldError`): nothing is sent or marked submitted
 * (`onSigned`). Nothing is granted here. Its receipt's block becomes the scope's floor (`raiseDirectFloor`): a node behind
 * it would answer the allowance it spent.
 *
 * A browser may free a released lock a moment late, and the step's approval (`grantDirect`) has just released this one: a
 * lock found taken is asked for again, never waited on in a queue nor taken from its holder, up to `DIRECT_LOCK_TRIES`
 * times `DIRECT_LOCK_GAP_MS` apart (a timer's turn each), the review read before each wait and after it. Only taking the
 * lock is tried again: once it is held, whatever happens under it goes on as it is, and nothing under it runs twice.
 */
async function sendDirect(
  ctx: RailContext,
  chainId: ChainId,
  spender: string,
  requiredWei: bigint | undefined,
  send: (onSigned: () => void, onConfirmed: (receipt: TxReceipt) => void) => Promise<Hex>,
  onSigned?: () => void,
): Promise<Hex> {
  const auth = manaAuthorization(chainId, spender);
  let locked = false;
  for (let tried = 1; ; tried++) {
    try {
      return await underGrantLock({ provider: ctx.provider, account: ctx.buyer, walletKind: ctx.walletKind, locks: ctx.locks, grantLockHeld: ctx.grantLockHeld, review: ctx.review, auth }, async () => {
        locked = true;
        await directAllowanceReady(ctx, auth, requiredWei);
        return send(
          () => {
            assertDirectSaleClear(auth, ctx.buyer);
            onSigned?.();
          },
          (receipt) => raiseDirectFloor(auth, ctx.buyer, receipt.blockNumber),
        );
      });
    } catch (e) {
      if (!locked && e instanceof GrantInProgressElsewhereError) {
        if (tried >= DIRECT_LOCK_TRIES) throw new DirectSaleHeldError("busy");
        if (!ctx.review.live()) throw new SaleCancelledError();
        await defaultSleep(DIRECT_LOCK_GAP_MS);
        if (!ctx.review.live()) throw new SaleCancelledError();
        continue;
      }
      if (!locked && e instanceof ExactGrantUnavailableError) throw new DirectSaleHeldError("unlocked");
      throw e;
    }
  }
}

/** Why a sale the buyer didn't approve MANA for bought nothing. */
export const NOT_APPROVED = "MANA spending was not approved, so nothing was bought.";

/** A relayed sale short of allowance whose buyer wasn't asked for it (`RailContext.approvedOnly`): nothing was signed or sent. */
export class ApprovalNotGivenError extends Error {
  constructor() {
    super(NOT_APPROVED);
    this.name = "ApprovalNotGivenError";
  }
}

/**
 * `exact`: an allowance short of `requiredWei` is set to exactly `requiredWei` instead of in full. Resolves to the context
 * the sale goes on with, whose check says what was granted here.
 */
async function ensureManaAllowance(ctx: RailContext, chainId: ChainId, spender: string, requiredWei: bigint | undefined, exact = false): Promise<RailContext> {
  const auth = manaAuthorization(chainId, spender);
  if (ctx.approvedOnly) {
    const covered = await relayedAllowanceCovers(ctx, auth, requiredWei, "covered");
    if (covered) return ctx;
    if (covered === null) throw new SaleAllowanceUnreadError();
    throw ctx.approvedOnly === "asked" ? new AllowanceShortError() : new ApprovalNotGivenError();
  }
  const { check } = ctx;
  const ask = (paying?: Pick<RailContext, "provider" | "gasless" | "review">) => ensureAuthorization({
    auth,
    provider: ctx.provider,
    account: ctx.buyer,
    walletKind: ctx.walletKind,
    reader: ctx.reader,
    relayerUrl: ctx.relayerUrl,
    fetchImpl: ctx.fetchImpl,
    locks: ctx.locks,
    grantLockHeld: ctx.grantLockHeld,
    // The rail's relay policy, the sale's own: a relay-only rail's allowance never goes from the wallet either.
    gasless: ctx.gasless,
    relayOnly: ctx.relayOnly,
    review: ctx.review,
    check,
    requiredWei,
    exact,
    ...paying,
  });
  const granted = await ask().catch(async (e: unknown) => {
    // An exact one goes through the relay or not at all.
    if (exact || !isGaslessUnavailable(e) || !e.call) throw e;
    return ask({ provider: await feePayer(ctx, e.call, e), gasless: false, review: { ...ctx.review, live: () => ctx.review.live(), exit: e.call.exit } });
  });
  return granted && check ? { ...ctx, check: (sent) => check(sent ?? "authorized") } : ctx;
}

/**
 * What the sale is about to go out as, for a caller that keeps it. `onSignedCall`: the relayed execution as signed.
 * `onWalletSend`: the wallet's own transaction instead, the relay having sent nothing. A throw from either stops the sale
 * before it goes.
 */
type SentCallHooks = { onSignedCall?: (call: SignedCall) => void; onWalletSend?: () => void };

/**
 * Relay `data` to `target` when gasless is on; a declined prompt or a relayed-but-unconfirmed call
 * propagates (never re-submitted directly: that could run it twice). Otherwise the wallet sends it: on the relay's chain,
 * only once the buyer chose to pay its fee (`feePayer`).
 * `onSigned` marks the hand-off: after the relayed signature (right before the relay is called), or
 * right before the wallet is asked to send. From then on the call may be broadcast. With `ctx.relayOnly`, a call the
 * relay can't run (or the relay off) is never sent from the wallet instead.
 */
async function relayOrSend(
  ctx: RailContext,
  opts: { target: MetaTxTarget; data: Hex; onSigned?: () => void; onBroadcast?: (txHash: Hex) => void; onConfirmed?: (receipt: TxReceipt) => void; what: string } & SentCallHooks,
): Promise<Hex> {
  // Relayed only on the chain the relay runs calls on: anywhere else the wallet sends it (`assertSender` held it to one that can).
  const gasless = relayRuns(opts.target.chainId, ctx.gasless ?? gaslessEnabled()) && !ctx.tooLow;
  let unsent: unknown = ctx.tooLow ? tooLowToRelay() : new GaslessUnavailableError("gasless checkout disabled", "disabled");
  // The hand-off waited on the wallet (its signature, or its approval before): a purchase no longer its caller's
  // (`RailContext.review`) by then is neither relayed nor handed to the wallet. The relay and the wallet's send read it too.
  const onSigned = () => {
    if (!ctx.review.live()) throw new SaleCancelledError();
    opts.onSigned?.();
  };
  // Relay only (ctx.relayOnly): with the relay off, or refusing, the purchase isn't sent at all.
  if (ctx.relayOnly && !gasless) throw new GaslessUnavailableError("Fee-free checkout is off, so this purchase wasn't sent.", "relayer-rejected");
  if (gasless) {
    try {
      const { txHash } = await relayMetaTransaction({
        provider: ctx.provider,
        reader: ctx.reader,
        target: opts.target,
        from: ctx.buyer,
        functionData: opts.data,
        relayerUrl: ctx.relayerUrl,
        fetchImpl: ctx.fetchImpl,
        review: ctx.review,
        check: ctx.check && (() => ctx.check!()),
        onSigned,
        onSignedCall: opts.onSignedCall,
      });
      opts.onBroadcast?.(txHash);
      await confirmMetaTx(txHash, opts.what, { chainId: opts.target.chainId, reader: ctx.reader, ...ctx.wait });
      return txHash;
    } catch (e) {
      if (isSignatureDeclined(e) || isMetaTxPending(e)) throw e;
      if (isGaslessUnavailable(e) && (e.reason === "relayer-unreachable" || e.refusal?.error === "rate_limited")) throw e;
      if (!isGaslessUnavailable(e) || !canPayGasItself(ctx.walletKind) || ctx.relayOnly) throw e;
      unsent = e;
    }
  }
  const provider = await feePayer(ctx, { chainId: opts.target.chainId, from: ctx.buyer, to: opts.target.address, data: opts.data }, unsent);
  return sendAndConfirm({
    provider,
    reader: ctx.reader,
    chainId: opts.target.chainId,
    from: ctx.buyer,
    to: opts.target.address,
    data: opts.data,
    review: ctx.review,
    check: ctx.check && (() => ctx.check!()),
    onHandoff: () => {
      onSigned();
      opts.onWalletSend?.();
    },
    onBroadcast: opts.onBroadcast,
    onConfirmed: opts.onConfirmed,
    wait: ctx.wait,
    what: opts.what,
  });
}

/** Listings on ONE marketplace (all discounted or none), paid in MANA. */
export async function acceptPayingMana(
  ctx: RailContext,
  opts: { trades: SignedTrade[]; coupons?: ListingCoupon[]; requiredManaWei?: bigint; onSigned?: () => void; onBroadcast?: (txHash: Hex) => void } & SentCallHooks,
): Promise<Hex> {
  const first = opts.trades[0];
  if (!first) throw new Error("No items to buy");
  const market = getMarketplaceForTrade(first);
  if (!market) throw new Error("The listing names no marketplace deployed on its chain");
  if (opts.coupons?.length && opts.coupons.length !== opts.trades.length) {
    throw new Error(`acceptWithCoupon needs one coupon per trade, got ${opts.coupons.length} for ${opts.trades.length} trades`);
  }
  assertSender({ chainId: market.chainId, walletKind: ctx.walletKind, relayOnly: ctx.relayOnly });
  const send = (onSigned?: () => void, onConfirmed?: (receipt: TxReceipt) => void, sale = ctx) =>
    relayOrSend(sale, {
      target: { address: market.address, chainId: market.chainId, name: market.name, version: market.version, metaTx: "functionData" },
      data: encodeMarketplaceCall(opts.trades, ctx.buyer, opts.coupons),
      onSigned,
      onBroadcast: opts.onBroadcast,
      onConfirmed,
      onSignedCall: opts.onSignedCall,
      onWalletSend: opts.onWalletSend,
      what: "The MANA purchase",
    });
  if (offRelayChain(first.chainId)) return sendDirect(ctx, first.chainId, market.address, opts.requiredManaWei, send, opts.onSigned);
  return send(opts.onSigned, undefined, await ensureManaAllowance(ctx, first.chainId, market.address, opts.requiredManaWei));
}

/** CollectionStore mints on one chain, paid in MANA. */
export async function mintPayingMana(
  ctx: RailContext,
  opts: { mints: MintToBuy[]; chainId: ChainId; requiredManaWei?: bigint; onSigned?: () => void; onBroadcast?: (txHash: Hex) => void } & SentCallHooks,
): Promise<Hex> {
  const store = requireContracts(opts.chainId).collectionStore;
  if (!store) throw new Error(`No CollectionStore on chain ${opts.chainId}`);
  const required = opts.requiredManaWei ?? opts.mints.reduce((sum, m) => sum + BigInt(m.item.priceWei), 0n);
  assertSender({ chainId: store.chainId, walletKind: ctx.walletKind, relayOnly: ctx.relayOnly });
  const send = (onSigned?: () => void, onConfirmed?: (receipt: TxReceipt) => void) =>
    relayOrSend(ctx, {
      target: { address: store.address, chainId: store.chainId, name: store.name, version: store.version, metaTx: "functionSignature" },
      data: encodeStoreBuy(opts.mints.map((m) => m.item), ctx.buyer),
      onSigned,
      onBroadcast: opts.onBroadcast,
      onConfirmed,
      onSignedCall: opts.onSignedCall,
      onWalletSend: opts.onWalletSend,
      what: "The MANA purchase",
    });
  if (offRelayChain(opts.chainId)) return sendDirect(ctx, opts.chainId, store.address, required, send, opts.onSigned);
  await ensureManaAllowance(ctx, opts.chainId, store.address, required);
  return send(opts.onSigned);
}

/** Listings and mints in MANA: one call per marketplace/discount group and one per mint chain. */
export async function buyManyWithMana(
  ctx: RailContext,
  opts: { trades: SignedTrade[]; coupons?: Record<string, ListingCoupon>; mints?: MintToBuy[]; manaWei?: bigint; onSigned?: () => void },
): Promise<Hex[]> {
  const mints = opts.mints ?? [];
  if (opts.trades.length === 0 && mints.length === 0) throw new Error("No items to buy");
  const groups = new Map<string, SignedTrade[]>();
  for (const t of opts.trades) {
    const key = `${t.chainId}:${t.contract.toLowerCase()}:${opts.coupons?.[t.id] ? "coupon" : "plain"}`;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const mintGroups = new Map<number, MintToBuy[]>();
  for (const m of mints) mintGroups.set(m.chainId, [...(mintGroups.get(m.chainId) ?? []), m]);
  const hashes: Hex[] = [];
  for (const group of groups.values()) {
    const coupons = opts.coupons ? group.map((t) => opts.coupons![t.id]).filter((c): c is ListingCoupon => c != null) : [];
    hashes.push(await acceptPayingMana(ctx, { trades: group, coupons: coupons.length ? coupons : undefined, requiredManaWei: opts.manaWei, onSigned: opts.onSigned }));
  }
  for (const [chainId, group] of mintGroups) {
    hashes.push(await mintPayingMana(ctx, { mints: group, chainId, onSigned: opts.onSigned }));
  }
  return hashes;
}

export async function buyWithMana(ctx: RailContext, opts: { trade: SignedTrade; coupon?: ListingCoupon; manaWei?: bigint; onSigned?: () => void }): Promise<Hex> {
  const [hash] = await buyManyWithMana(ctx, { trades: [opts.trade], coupons: opts.coupon ? { [opts.trade.id]: opts.coupon } : undefined, manaWei: opts.manaWei, onSigned: opts.onSigned });
  return hash!;
}

export async function buyMintWithMana(ctx: RailContext, opts: { mint: MintToBuy; onSigned?: () => void }): Promise<Hex> {
  const [hash] = await buyManyWithMana(ctx, { trades: [], mints: [opts.mint], onSigned: opts.onSigned });
  return hash!;
}

/**
 * The terms a credits + MANA purchase settles on, checked against the credit the node returned. For a line quoted
 * `quotedCents` whose sale moves `priceWei` MANA (a mint's price, or a MANA listing's after its coupon), the credit for
 * the Credits part `partCents` must be exactly `C = floor(priceWei * partCents / quotedCents)`, the node's own sizing;
 * the buyer's MANA is then `G = priceWei - C`. Anything else stops the purchase before it is sent: a credit that is not
 * that share, no MANA left to pay, or more than the buyer confirmed (`confirmedWei`). Both caps are encoded from these.
 */
export function splitTerms(opts: {
  priceWei: bigint;
  quotedCents: number;
  partCents: number;
  credit: { amount: string; availableAmount: string };
  confirmedWei: bigint;
}): { creditWei: bigint; gapWei: bigint } {
  const { priceWei, quotedCents, partCents } = opts;
  if (!Number.isSafeInteger(quotedCents) || !Number.isSafeInteger(partCents) || partCents <= 0 || partCents >= quotedCents || priceWei <= 0n) {
    throw new Error("The Credits part is not inside the price.");
  }
  const share = (priceWei * BigInt(partCents)) / BigInt(quotedCents);
  if (share <= 0n) throw new Error("The Credits part is too small to carry any MANA.");
  if (BigInt(opts.credit.amount) !== share || BigInt(opts.credit.availableAmount) !== share) {
    throw new Error("The credit is not the share of the price it should be.");
  }
  const gapWei = priceWei - share;
  if (gapWei <= 0n) throw new Error("No MANA is left to pay: the terms changed.");
  if (gapWei > opts.confirmedWei) throw new Error("The MANA this needs moved past the amount shown.");
  return { creditWei: share, gapWei };
}

/**
 * The purchase stopped being its caller's (`RailContext.review` ended: its dialog closed, its listing or terms changed)
 * before its sale was kept or sent: after its approval, or while its own signature was asked. Nothing of the sale was sent,
 * and its credit is released like any purchase that failed before it left. A `ReviewEndedError`, as the primitives throw.
 */
export class SaleCancelledError extends ReviewEndedError {
  constructor() {
    super("The purchase was closed before it was sent, so nothing was bought.");
    this.name = "SaleCancelledError";
  }
}

/**
 * The call a split's sale makes: the CreditsManager it goes to, the external call it runs there, and the useCredits call
 * itself, encoded (`useCredits`), exactly as either rail sends it (the relay inside its meta-transaction).
 */
export type SplitDispatch = { manager: string; target: Hex; selector: Hex; callData: Hex; useCredits: Hex };

type GapOptions = {
  credits: SpendableCredit[];
  manaGapWei: bigint;
  /**
   * Right before the sale goes to the relay or the wallet, once the allowance is in place: from here on it may be sent,
   * so a failure after this is a sale whose outcome must be found out, not one that never left. It is given the call the
   * sale makes (its CreditsManager and its external call), which the caller keeps to tell this sale's execution apart
   * (splitEvidence.ts). A throw here stops the sale before anything is sent (the caller could not record it).
   */
  onDispatch?: (call: SplitDispatch) => void;
  /**
   * The exact bytes the sale leaves as, right before they leave: the relayed execution as signed (the call data the relay
   * sends to the manager), or the useCredits call the wallet is handed (after a relay that proved it sent nothing, these
   * are the ones that may leave). The caller keeps their identity with the sale (`splitEnvelope`): only a revert of these
   * very bytes says this sale failed. A throw here stops them unsent.
   */
  onEnvelope?: (dispatched: Hex, by: "relay" | "wallet") => void;
  onBroadcast?: (info: { txHash: Hex }) => void;
  onReverted?: (info: { txHash: string | null }) => void;
  onUnobservable?: () => void;
};

/**
 * Credits first, MANA for the remainder, in ONE useCredits: the CreditsManager pulls the gap from the
 * buyer's MANA, so its allowance is exactly the gap. The two caps are encoded apart: `maxCreditedValue`
 * is the credit's own value, `maxUncreditedValue` the gap the buyer confirmed, never raised here. Only
 * ever reached from the MANA option of an eligible primary line.
 */
async function payGapWithMana(ctx: RailContext, target: PurchaseTarget, opts: GapOptions): Promise<Hex> {
  try {
    return await payGapWithManaNow(ctx, target, opts);
  } catch (e) {
    // The review read by the relay or the wallet's send itself: the sale's cancellation, as the split's callers say it.
    throw e instanceof ReviewEndedError && !(e instanceof SaleCancelledError) && !(e instanceof GrantCancelledError) ? new SaleCancelledError() : e;
  }
}

async function payGapWithManaNow(ctx: RailContext, target: PurchaseTarget, opts: GapOptions): Promise<Hex> {
  if (opts.credits.length === 0) throw new Error("No credits to spend: use the MANA-only rail for that");
  if (opts.manaGapWei <= 0n) throw new Error("No MANA gap to cover: use the credits-only rail for that");
  const chainId = targetChainId(target);
  // The book's manager, which pulls the gap: a credit signed for any other is refused before this approves.
  const spender = creditsManagerFor(chainId, opts.credits).address;
  assertSender({ chainId, walletKind: ctx.walletKind, relayOnly: ctx.relayOnly });
  ctx = await ensureManaAllowance(ctx, chainId, spender, opts.manaGapWei, true);
  // Its approval may have taken a while (signed, relayed, confirmed): a purchase gone meanwhile is neither kept nor signed.
  if (!ctx.review.live()) throw new SaleCancelledError();
  const creditsValue = opts.credits.reduce((acc, c) => acc + BigInt(c.availableAmount), 0n);
  const purchase: AnyPurchase = { ...purchaseFor(target, opts.credits, creditsValue.toString()), maxUncreditedValue: opts.manaGapWei.toString() };
  // The call both rails send (the relay's meta-transaction wraps it; the wallet sends it as is), built once: what the caller
  // keeps of it is what leaves, never a second build (its external call carries a salt of its own each time).
  const built = buildGroupUseCreditsArgs(groupPurchases([purchase])[0]!, ctx.buyer);
  const call = built.args.externalCall;
  let unsent: unknown = new GaslessUnavailableError("gasless checkout disabled", "disabled");
  opts.onDispatch?.({ manager: built.manager.address, target: call.target, selector: call.selector, callData: call.data, useCredits: built.data });
  if (relayRuns(chainId, ctx.gasless ?? gaslessEnabled())) {
    let relayed: Hex | undefined;
    try {
      relayed = await buyOneGasless(ctx, {
        purchase,
        built,
        // Signed, not yet kept or sent: a purchase gone while its wallet prompt was open sends nothing (as its approval).
        onSignedCall: ({ data }) => {
          if (!ctx.review.live()) throw new SaleCancelledError();
          opts.onEnvelope?.(data, "relay");
        },
      });
      opts.onBroadcast?.({ txHash: relayed });
      await waitForSettlement(ctx.reader, chainId, relayed, ctx.wait);
      return relayed;
    } catch (e) {
      // The relay answered its hash: only that hash's receipt, mined and reverted, may say the credit went unspent (the caller
      // checks it carries the bytes this sale left as, `onEnvelope`). Any other failure (a receipt read aborted or failed, no
      // receipt in time) leaves the sale pending, never sent again.
      if (relayed) {
        if (isRevertedTxError(e) && revertedTxHash(e)?.toLowerCase() === relayed.toLowerCase()) opts.onReverted?.({ txHash: relayed });
        throw e;
      }
      if (isSignatureDeclined(e) || isSettlementPending(e) || e instanceof TxPendingError) throw e;
      if (!isGaslessUnavailable(e)) throw e;
      // Only a relay that proved nothing was sent lets the wallet send the sale instead: any other failure (a lost
      // answer, an unknown one) may have sent it, so its credit may be consumed and it is not sent twice.
      if (!provedNotSent(e)) {
        opts.onUnobservable?.();
        throw e;
      }
      if (e.refusal?.error === "rate_limited" || !canPayGasItself(ctx.walletKind)) throw e;
      unsent = e;
    }
  }
  const provider = await feePayer(ctx, { chainId, from: ctx.buyer, to: built.manager.address, data: built.data }, unsent);
  assertCreditsHeld(opts.credits);
  let handedOff = false;
  try {
    return await buyOneWithCredits({ ...ctx, provider }, {
      purchase,
      built,
      onHandoff: (data) => {
        // Right before the wallet is asked to send it: a purchase gone by now isn't handed over.
        if (!ctx.review.live()) throw new SaleCancelledError();
        opts.onEnvelope?.(data, "wallet");
        handedOff = true;
      },
      onBroadcast: opts.onBroadcast,
      onReverted: opts.onReverted,
    });
  } catch (e) {
    // Handed to the wallet, the sale may have gone out though no hash came back (a wallet that disconnected after
    // broadcasting answers 4900): only the buyer's refusal, the page's own before the wallet got it, or a mined revert
    // proves its credit untouched.
    if (handedOff && !isWalletRefusal(e) && !wasRefusedBeforeWallet(e) && !isRevertedTxError(e)) opts.onUnobservable?.();
    throw e;
  }
}

export function buyWithCreditsAndMana(ctx: RailContext, opts: GapOptions & { trade: SignedTrade; coupon?: ListingCoupon }): Promise<Hex> {
  return payGapWithMana(ctx, { kind: "trade", trade: opts.trade, coupon: opts.coupon }, opts);
}

export function buyMintWithCreditsAndMana(ctx: RailContext, opts: GapOptions & { mint: MintToBuy }): Promise<Hex> {
  return payGapWithMana(ctx, { kind: "store", mint: opts.mint }, opts);
}
