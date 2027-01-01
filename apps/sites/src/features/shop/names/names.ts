// from: shop@94584a5c:app/src/lib/names.ts, marketplace@f3956826:webapp/src/modules/ens/{sagas,utils}.ts,
// catalyrst-v2 sites/src/data/lib/catalyst/marketplace/name-claim.ts (the registrar flow v2 runs today)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace sources). Licensed under the Apache License, Version 2.0.
// Primary NAME registration. SHOP.md: credits are the displayed price and the main action; a web3
// wallet also sees direct MANA registration through the registrar controller on Ethereum, second.
// A NAME resale is a different sale (MANA only) and never comes through here.
//
// Credits (CLAIM_NAME_WITH_CREDITS_REQUEST, upstream `registerNameWithUsdCredits`): reserve one credit
// for the NAME's credits quote, fetch the server-built cross-chain route (`/shop-api/v1/names/credit-route`),
// submit `CreditsManager.useCredits` on Polygon with the route as its external call, then follow the
// Across fill until the NAME is minted on Ethereum. The credit is released only while the origin
// transaction is known not to have been sent; once it may have been, the reservation is kept and the
// server's reconciler settles it. The server refuses the route while NAME credits are closed
// (docs/shop/CONTRACTS.md "NAME credits"), which the modal shows as the credits option being unavailable.
//
// MANA (CLAIM_NAME_REQUEST, upstream `registerNameWithEthereumMana`): the buyer's own wallet approves
// 100 MANA to DCLControllerV2 and calls `register(name, buyer)` on Ethereum, paying the gas itself.

import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { creditOrigin } from "@shop/credits/credits";
import { noteEndedCredits } from "@shop/credits/endedCredits";
import { noteSpentCredits } from "@shop/credits/spentCredits";
import { pageLocalStorage } from "@web-core/pageStorage";
import { assertReviewLive, ReviewEndedError, type ReviewToken } from "@shop/model/review";
import type { Hex } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isShopApiError } from "@shop/api/client";
import { type ShopClient } from "@shop/api/shop";
import type { AuthorizedCredit, CreditAuthorization } from "@shop/api/types";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { manaUsdCentsCeil, type ManaUsdRate, type ManaWei, type UsdCents } from "@shop/model/money";
import { requireChain, wasRefusedBeforeWallet, WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { isWalletRefusal } from "@dcl/one-ui/apps/shop/checkout/chain/wallet";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { isGaslessUnavailable, isSignatureDeclined, provedNotSent } from "@shop/checkout/chain/metatx";
import { relayMetaTransaction } from "@/data/lib/shop/checkout/chain/metatx";
import { shopChainReader, type ChainReader as ShopChainReader } from "@/data/lib/shop/checkout/chain/rpc";
import { landChainId } from "@/data/lib/shop/land-chain";
import { landNetwork } from "@shop/land/contracts";
import {
  AccountChangedError,
  encodeCall,
  ensureAllowance,
  hasEnded,
  readContract,
  sendTransaction,
  TxPendingError,
  TxRevertedError,
  waitForReceipt,
  walletReader,
  type ChainReader,
} from "@dcl/one-ui/apps/shop/land/evm";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";
import { NAME_PRICE_IN_WEI, NAME_PRICE_WEI, nameTokenIdOf, registrarAbi } from "@shop/names/name";
import { submitNameWithMana } from "@shop/names/mana";
import { keepNonce, learnNonce, nonceOf, type Ask } from "@shop/market/lib/sent";
import { APPROVAL_REVERTED } from "../market/lib/tx";
import { lookAtRegistration } from "./lookAtName";

export { controllerAbi, InsufficientManaError, NameControllerChangedError, NameTakenError } from "@shop/names/mana";

export {
  checkNameAvailability,
  NAME_CHECK_DEBOUNCE_MS,
  NAME_INVALID_TEXT,
  NAME_MAX_LENGTH,
  NAME_MIN_LENGTH,
  NAME_PRICE_WEI,
  nameTokenIdOf,
  registrarAbi,
  sanitizeNameInput,
  validateName,
  type NameAvailability,
} from "@shop/names/name";

/** USD cents a NAME costs at `rate`: 100 MANA, rounded up (upstream `sizeNameUsdCents`). */
export function sizeNameUsdCents(rate: ManaUsdRate): UsdCents | null {
  return manaUsdCentsCeil(NAME_PRICE_WEI as ManaWei, rate);
}

export type NameRouteProvider = "axelar" | "across";

export type NameRouteExternalCall = { target: string; selector: string; data: string; expiresAt: number; salt: string };

/**
 * `GET /shop-api/v1/names/credit-route`: the server-built, server-signed route (legacy `/credits/credits-name-route`),
 * with the NAME's credit signed beside it: a NAME's credit is signed only with its route.
 */
export type NameCreditRoute = {
  externalCall: NameRouteExternalCall;
  customExternalCallSignature: string;
  quoteId: string;
  estimatedRouteDuration: number;
  fromChainId: string;
  toChainId: string;
  provider?: NameRouteProvider;
  credit?: AuthorizedCredit;
};

export class NameRouteCostTooHighError extends Error {
  override name = "NameRouteCostTooHighError";
  constructor() {
    super("Name registration is temporarily unavailable due to high network costs");
  }
}

/** The server does not register NAMEs with credits right now (upstream 404 `NAMES_DISABLED`). */
export class NameCreditsClosedError extends Error {
  override name = "NameCreditsClosedError";
  constructor() {
    super("Registering a NAME with Credits is not available right now.");
  }
}

/** The credit was consumed but the NAME was not minted; the bridged MANA went to recovery. Never retry. */
export class NameNotRegisteredError extends Error {
  override name = "NameNotRegisteredError";
  constructor() {
    super("The name could not be registered on Ethereum; your funds were recovered.");
  }
}

/** Whether the credit was spent is unknown: a retry could double-spend. */
export class NameSettlementUnknownError extends Error {
  override name = "NameSettlementUnknownError";
  constructor() {
    super("We couldn't confirm whether the purchase went through.");
  }
}

/** What purchases with Credits failed with while they may still go through. */
const undecided = new WeakSet<object>();
/** Whether the purchase with Credits that failed with `e` may still go through, or spent them: nobody knows they come back. */
export const creditsUndecided = (e: unknown): boolean => typeof e === "object" && e !== null && undecided.has(e);

/** The Polygon chain the credits of an Ethereum NAME network settle on. */
export function creditsChainFor(ethereumChainId: ChainId): ChainId {
  return ethereumChainId === CHAIN.SEPOLIA ? CHAIN.AMOY : CHAIN.POLYGON;
}

export async function fetchNameCreditRoute(
  name: string,
  opts: { chainId?: ChainId; provider?: NameRouteProvider; creditId?: string; client?: ShopClient; signal?: AbortSignal } = {},
): Promise<NameCreditRoute> {
  const client = opts.client ?? shopClient();
  const chainId = opts.chainId ?? creditsChainFor(landChainId());
  try {
    return await client.credits.nameRoute<NameCreditRoute>({ name, chainId, provider: opts.provider ?? "across", creditId: opts.creditId }, { signal: opts.signal });
  } catch (e) {
    const code = isShopApiError(e) ? (e.body as { code?: unknown } | null)?.code : undefined;
    if (code === "ROUTE_COST_TOO_HIGH") throw new NameRouteCostTooHighError();
    if (code === "NAMES_DISABLED") throw new NameCreditsClosedError();
    throw e;
  }
}

/** A credit id as the bytes32 salt `useCredits` takes (upstream `idToSalt`). */
export function idToSalt(id: string): Hex {
  if (!id) return `0x${"00".repeat(32)}`;
  const hex = id.startsWith("0x") ? id.slice(2) : Array.from(new TextEncoder().encode(id), (b) => b.toString(16).padStart(2, "0")).join("");
  return `0x${hex.padStart(64, "0")}`;
}

export type NameUseCreditsArgs = {
  credits: { value: string; expiresAt: number; salt: Hex }[];
  creditsSignatures: string[];
  externalCall: NameRouteExternalCall;
  customExternalCallSignature: string;
  maxUncreditedValue: string;
  maxCreditedValue: string;
};

/**
 * The NAME's signed credit, from its route: the one this purchase authorized (same id, value, expiry and manager),
 * with its signature. A route that carries no credit, or another one, is refused before anything is sent.
 */
export function routeCredit(authorized: Omit<AuthorizedCredit, "signature">, route: NameCreditRoute): AuthorizedCredit {
  const credit = route.credit;
  const same =
    credit &&
    credit.id.toLowerCase() === authorized.id.toLowerCase() &&
    credit.amount === authorized.amount &&
    credit.availableAmount === authorized.availableAmount &&
    Number(credit.expiresAt) === Number(authorized.expiresAt) &&
    credit.contract.toLowerCase() === authorized.contract.toLowerCase();
  if (!same || typeof credit.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(credit.signature)) {
    throw new Error("The NAME's route came without its credit");
  }
  return credit;
}

/**
 * useCredits arguments for a NAME: the credit pays, the server-signed route IS the operation,
 * `maxCreditedValue` is the 100 MANA price and `maxUncreditedValue` whatever the credit cannot cover.
 */
export function buildNameUseCreditsArgs(credit: AuthorizedCredit, route: NameCreditRoute): NameUseCreditsArgs {
  const uncredited = NAME_PRICE_WEI - BigInt(credit.availableAmount);
  return {
    credits: [{ value: credit.amount, expiresAt: Number(credit.expiresAt), salt: idToSalt(credit.id) }],
    creditsSignatures: [credit.signature],
    externalCall: { ...route.externalCall },
    customExternalCallSignature: route.customExternalCallSignature,
    maxUncreditedValue: uncredited < 0n ? "0" : uncredited.toString(),
    maxCreditedValue: NAME_PRICE_IN_WEI,
  };
}

export const useCreditsAbi = [
  {
    type: "function",
    name: "useCredits",
    stateMutability: "nonpayable",
    inputs: [
      {
        name: "_args",
        type: "tuple",
        components: [
          {
            name: "credits",
            type: "tuple[]",
            components: [
              { name: "value", type: "uint256" },
              { name: "expiresAt", type: "uint256" },
              { name: "salt", type: "bytes32" },
            ],
          },
          { name: "creditsSignatures", type: "bytes[]" },
          {
            name: "externalCall",
            type: "tuple",
            components: [
              { name: "target", type: "address" },
              { name: "selector", type: "bytes4" },
              { name: "data", type: "bytes" },
              { name: "expiresAt", type: "uint256" },
              { name: "salt", type: "bytes32" },
            ],
          },
          { name: "customExternalCallSignature", type: "bytes" },
          { name: "maxUncreditedValue", type: "uint256" },
          { name: "maxCreditedValue", type: "uint256" },
        ],
      },
    ],
    outputs: [],
  },
] as const;

export function encodeUseCredits(args: NameUseCreditsArgs): Hex {
  return encodeCall(useCreditsAbi, "useCredits", [
    {
      credits: args.credits.map((c) => ({ value: BigInt(c.value), expiresAt: BigInt(c.expiresAt), salt: c.salt })),
      creditsSignatures: args.creditsSignatures,
      externalCall: {
        target: args.externalCall.target,
        selector: args.externalCall.selector,
        data: args.externalCall.data,
        expiresAt: BigInt(args.externalCall.expiresAt),
        salt: idToSalt(args.externalCall.salt),
      },
      customExternalCallSignature: args.customExternalCallSignature,
      maxUncreditedValue: BigInt(args.maxUncreditedValue),
      maxCreditedValue: BigInt(args.maxCreditedValue),
    },
  ]);
}

export type AcrossNameStatus = {
  status: "pending" | "filled" | "refunded" | "expired";
  destinationTxHash: string | null;
  /** null: Across did not report it, which is not the same as false. */
  actionsSucceeded: boolean | null;
};

const ACROSS_API_URL = "https://app.across.to/api";

/** Polls Across until the deposit is terminal or the attempts run out (returns the last `pending`). */
export async function pollAcrossNameStatus(
  originTxHash: string,
  opts: { intervalMs?: number; maxAttempts?: number; fetchImpl?: typeof fetch; apiUrl?: string; originChainId?: number } = {},
): Promise<AcrossNameStatus> {
  const doFetch = opts.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const interval = opts.intervalMs ?? 10_000;
  const attempts = opts.maxAttempts ?? 60;
  let last: AcrossNameStatus = { status: "pending", destinationTxHash: null, actionsSucceeded: null };
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await doFetch(`${opts.apiUrl ?? ACROSS_API_URL}/deposit/status?originChainId=${opts.originChainId ?? 137}&depositTxHash=${originTxHash}`);
      if (res.ok) {
        const data = (await res.json()) as { status?: string; fillTx?: string; fillTxnRef?: string; actionsSucceeded?: boolean };
        const status = (data.status ?? "pending").toLowerCase();
        const destinationTxHash = data.fillTx ?? data.fillTxnRef ?? null;
        const actionsSucceeded = typeof data.actionsSucceeded === "boolean" ? data.actionsSucceeded : null;
        if (status === "filled") return { status: "filled", destinationTxHash, actionsSucceeded };
        if (status === "refunded" || status === "expired") return { status, destinationTxHash: null, actionsSucceeded: false };
        last = { status: "pending", destinationTxHash, actionsSucceeded };
      } else await res.body?.cancel();
    } catch {
      // Not indexed yet or a transient failure: back off and retry.
    }
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return last;
}

/** What the screen watching a registration says; the phases last very different times. */
export type NameRegistrationStage = "preparing" | "awaiting-confirmation" | "confirming" | "registering";

/**
 * `unconfirmed`: the buyer's transaction was sent and has no receipt yet, so it can still revert and nothing is paid for
 * certain. `pending`: it confirmed, and the NAME is on its way to being registered on Ethereum.
 */
export type NameRegistrationResult =
  | { status: "registered"; originTxHash: string; destinationTxHash: string | null }
  /** `creditId`: the credit it was paid with, for whoever finds it done later. */
  | { status: "unconfirmed" | "pending"; originTxHash: string; creditId: string };

/** The credit names another Credits manager than the Shop's on its chain. Nothing was asked of the wallet. */
export class CreditsManagerMismatchError extends Error {
  override name = "CreditsManagerMismatchError";
  constructor() {
    super("This credit names a Credits manager the Shop does not know, so nothing was sent. Refresh the page and review it again.");
  }
}

/** The Shop's Credits manager on `chainId`, when `manager` is that contract; any other address is refused. */
function knownCreditsManager(chainId: ChainId, manager: string) {
  const known = requireContracts(chainId).creditsManager;
  if (!known || known.address.toLowerCase() !== manager.toLowerCase()) throw new CreditsManagerMismatchError();
  return known;
}

/** Submits the useCredits call; the default is the buyer's own wallet on Polygon (the buyer pays gas). */
export type UseCreditsSubmitter = (req: { chainId: ChainId; manager: string; buyer: string; args: NameUseCreditsArgs; review: ReviewToken }) => Promise<string>;

export function walletUseCreditsSubmitter(provider: Eip1193Provider): UseCreditsSubmitter {
  return ({ chainId, manager, buyer, args, review }) => sendTransaction(provider, { chainId, from: buyer, to: manager, data: encodeUseCredits(args), review });
}

/**
 * A managed (in-app) wallet holds no gas: its useCredits is signed as a meta-transaction on the
 * CreditsManager and relayed. A relay that gave no usable answer is reported as unobservable, never
 * as a failure the reservation could be released on.
 */
export function relayedUseCreditsSubmitter(
  provider: Eip1193Provider,
  opts: { reader?: ShopChainReader; relayerUrl?: string; fetchImpl?: typeof fetch } = {},
): UseCreditsSubmitter {
  return async ({ chainId, manager, buyer, args, review }) => {
    const known = knownCreditsManager(chainId, manager);
    try {
      const { txHash } = await relayMetaTransaction({
        provider,
        reader: opts.reader ?? shopChainReader(),
        target: { address: known.address, chainId, name: known.name, version: known.version, metaTx: "functionData" },
        from: buyer,
        functionData: encodeUseCredits(args),
        relayerUrl: opts.relayerUrl,
        fetchImpl: opts.fetchImpl,
        review,
      });
      return txHash;
    } catch (e) {
      if (isGaslessUnavailable(e) && e.reason === "relayer-unreachable") {
        const unreachable = Object.assign(new Error(e.message), { refusal: e.refusal });
        unreachable.name = "RelayerUnreachableError";
        throw unreachable;
      }
      throw e;
    }
  };
}

const POLYGON_MANA: Record<number, string> = {
  [CHAIN.POLYGON]: "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4",
  [CHAIN.AMOY]: "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0",
};

export type RegisterWithCreditsInput = {
  name: string;
  /** The buyer's confirmation (`@shop/model/review`): read before the credit is asked for and before each wallet action. */
  review: ReviewToken;
  /** The signed-in account: payer and beneficiary (the route registers to the signed-fetch identity). */
  buyer: string;
  /** The credits leg in cents: the NAME's credits quote, or less on the mixed rail (never zero). */
  creditsCents: UsdCents;
  /** The full credits quote, to tell the credits-only purchase from the mixed rail. */
  quotedCents: UsdCents;
  /** The most MANA the mixed rail may pull, as shown to the buyer. */
  maxManaWei?: bigint;
  provider: Eip1193Provider;
  client?: ShopClient;
  submit?: UseCreditsSubmitter;
  chainId?: ChainId;
  route?: NameRouteProvider;
  acrossPoll?: { intervalMs?: number; maxAttempts?: number; fetchImpl?: typeof fetch };
  wait?: Parameters<typeof waitForReceipt>[2];
  onProgress?(stage: NameRegistrationStage): void;
};

/**
 * CLAIM_NAME_WITH_CREDITS_REQUEST. Releases the reservation only while the origin transaction is
 * known unsent; returns `unconfirmed` when the origin transaction, or `pending` when the bridge, has not
 * finished within the wait (the reservation stays, the server's reconciler settles it). A MANA approval
 * that has not confirmed throws `TxPendingError`: the origin transaction was never sent.
 */
export async function registerNameWithUsdCredits(input: RegisterWithCreditsInput): Promise<NameRegistrationResult> {
  const progress = (stage: NameRegistrationStage) => {
    try {
      input.onProgress?.(stage);
    } catch {
      // Reporting progress must not abort a purchase.
    }
  };
  const client = input.client ?? shopClient();
  const chainId = input.chainId ?? creditsChainFor(landChainId());
  const buyer = input.buyer.toLowerCase();
  const payingWithMana = input.creditsCents < input.quotedCents;
  if (input.creditsCents <= 0) throw new Error("A NAME is paid with at least one Credit.");
  let salt: string | null = null;
  let origin: "unsent" | "sent" | "unobservable" = "unsent";
  let asked = false;
  progress("preparing");
  try {
    assertReviewLive(input.review);
    const authorized: CreditAuthorization = await client.authorizations.authorize({ usdPriceCents: input.creditsCents, name: input.name, ...creditOrigin(isIapMode() ? "mobile" : "website") }, { review: input.review });
    salt = authorized.credit.id;
    // The node signs a route only for a live NAME credit, and binds it to the one named here.
    const route = await fetchNameCreditRoute(input.name, { chainId, provider: input.route ?? "across", creditId: salt, client });
    // The credit is signed only with its route: it comes back with it, and must be the one authorized above.
    const credit = routeCredit(authorized.credit, route);
    // Whoever submits it, the wallet approves MANA to, and calls, only the Shop's own manager on this chain.
    knownCreditsManager(chainId, credit.contract);
    if (!payingWithMana && BigInt(authorized.maxCreditedValue) < NAME_PRICE_WEI) throw new Error("Credit under-sized for the name price");
    if (payingWithMana) {
      const gap = NAME_PRICE_WEI - BigInt(authorized.credit.availableAmount);
      if (input.maxManaWei != null && gap > input.maxManaWei) throw new Error("The MANA needed moved past what was agreed");
      if (gap > 0n) {
        progress("awaiting-confirmation");
        await ensureAllowance(input.provider, {
          chainId,
          token: POLYGON_MANA[chainId] ?? POLYGON_MANA[CHAIN.POLYGON]!,
          owner: buyer,
          spender: authorized.credit.contract,
          required: gap,
          wait: input.wait,
          review: input.review,
        });
      }
    }
    progress("awaiting-confirmation");
    const args = buildNameUseCreditsArgs(credit, route);
    const submit = input.submit ?? walletUseCreditsSubmitter(input.provider);
    let originTxHash: string;
    asked = true;
    try {
      originTxHash = await submit({ chainId, manager: authorized.credit.contract, buyer, args, review: input.review });
    } catch (e) {
      if ((e as { name?: string } | null)?.name === "RelayerUnreachableError") {
        origin = "unobservable";
        const unknown: Error & { cause?: unknown } = new NameSettlementUnknownError();
        unknown.cause = e;
        throw unknown;
      }
      throw e;
    }
    origin = "sent";
    client.authorizations.submitted({ salts: [salt], txHash: originTxHash }).catch(() => {});
    progress("confirming");
    try {
      await waitForReceipt(input.provider, originTxHash, input.wait);
    } catch (e) {
      if (e instanceof TxPendingError) return { status: "unconfirmed", originTxHash, creditId: salt };
      throw e;
    }
    if ((input.route ?? "across") !== "across") return { status: "pending", originTxHash, creditId: salt };
    progress("registering");
    const across = await pollAcrossNameStatus(originTxHash, { ...input.acrossPoll, originChainId: chainId });
    if (across.status === "pending") return { status: "pending", originTxHash, creditId: salt };
    if (across.status === "filled" && across.actionsSucceeded === null) return { status: "pending", originTxHash, creditId: salt };
    if (across.status !== "filled" || across.actionsSucceeded !== true) throw new NameNotRegisteredError();
    noteSpentCredits(pageLocalStorage(), buyer, [salt]);
    return { status: "registered", originTxHash, destinationTxHash: across.destinationTxHash };
  } catch (e) {
    let ended = !salt;
    if (salt && origin === "unsent") {
      // Once the wallet was asked, only an answer that proves it wasn't sent says that it can't buy any more.
      const unasked = !asked || e instanceof WrongNetworkError || e instanceof AccountChangedError || e instanceof ReviewEndedError || wasRefusedBeforeWallet(e);
      ended = unasked || isWalletRefusal(e) || isSignatureDeclined(e) || provedNotSent(e);
      if (ended) noteEndedCredits([salt]);
      await client.authorizations.cancel({ salts: [salt] }).catch(() => {});
    }
    if (!ended && typeof e === "object" && e !== null) undecided.add(e);
    throw e;
  }
}

// ---- direct MANA registration on Ethereum ----

const PENDING_KEY = (account: string, name: string) => `dcl-shop-name-register:v1:${account.toLowerCase()}:${name.toLowerCase()}`;

function pendingStore(): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

/** A registration already handed to the wallet for this account and NAME, so a retry follows it instead of paying twice. */
export function pendingNameRegistration(account: string, name: string): string | null {
  try {
    const [, hash, nonce] = /^(0x[0-9a-fA-F]{64})(?::(\d+))?$/.exec(pendingStore()?.getItem(PENDING_KEY(account, name)) ?? "") ?? [];
    if (!hash) return null;
    // A node forgets a transaction the wallet replaced, so after a reload its nonce comes from here.
    if (nonce) keepNonce(hash, account, BigInt(nonce));
    return hash;
  } catch {
    return null;
  }
}

function savePending(account: string, name: string, hash: string | null) {
  try {
    const nonce = hash && nonceOf(hash, account);
    if (hash) pendingStore()?.setItem(PENDING_KEY(account, name), nonce === null ? hash : `${hash}:${nonce}`);
    else pendingStore()?.removeItem(PENDING_KEY(account, name));
  } catch {
    // Without storage a retry re-checks availability, which catches a registration that landed.
  }
}

/** How far a registration has got. With MANA, `clearing`: an allowance that is set but short goes to zero first. */
export type NameBuyStage = NameRegistrationStage | "clearing" | "approving";

/** The purchase's MANA approval, or the clearing before it, was sent and has not confirmed. The registration never was. */
export class NameApprovalPendingError extends TxPendingError {
  constructor(
    txHash: string,
    readonly step: "clear" | "approve",
  ) {
    super(txHash);
  }
}

/**
 * The approval or clearing each buyer sent whose end this page hasn't seen. While it may still mine, the wallet isn't asked
 * for another: behind it, that one would change one allowance into another and revert. It lives in this page's memory, so a
 * reload lets go of one the wallet dropped.
 */
const unconfirmedApprovals = new Map<string, { hash: string; step: "clear" | "approve" }>();

export function resetNameApprovalsForTests(): void {
  unconfirmedApprovals.clear();
}

/** The registration this page kept for the buyer and NAME has ended, however it did: a later purchase starts anew. */
export function settlePendingRegistration(account: string, name: string): void {
  savePending(account, name, null);
}

export type RegisterWithManaInput = {
  name: string;
  /** The buyer's confirmation (`@shop/model/review`): read right before each wallet action. */
  review: ReviewToken;
  buyer: string;
  provider: Eip1193Provider;
  /** Only a web3 wallet session can pay Ethereum gas itself (upstream `canPayGasItself`). */
  sessionKind: "web3" | "web2" | "signedOut";
  chainId?: ChainId;
  reader?: ChainReader;
  wait?: Parameters<typeof waitForReceipt>[2];
  onProgress?(stage: NameBuyStage): void;
};

/**
 * CLAIM_NAME_REQUEST: register with the buyer's MANA on Ethereum. Verifies the controller still
 * charges `PRICE` in MANA for the configured registrar, the NAME is free, the balance covers it, then
 * approves (only when short, clearing first an allowance that isn't zero) and registers, and checks the registrar now
 * names the buyer. Returns `unconfirmed` when the registration was sent and has not confirmed within the wait. A MANA approval,
 * or its clearing, that has not confirmed throws `NameApprovalPendingError`: the registration was never sent. So does one
 * sent before that hasn't ended, and the wallet is asked for nothing. A registration sent before is followed, unless it
 * can't run any more.
 */
export async function registerNameWithEthereumMana(
  input: RegisterWithManaInput,
): Promise<{ status: "registered"; originTxHash: string; tokenId: string } | { status: "unconfirmed"; originTxHash: string }> {
  if (input.sessionKind !== "web3") throw new Error("This wallet cannot pay its own gas on Ethereum");
  const progress = (stage: NameBuyStage) => {
    try {
      input.onProgress?.(stage);
    } catch {
      // Reporting progress must not abort a purchase.
    }
  };
  const chainId = input.chainId ?? landChainId();
  const network = landNetwork(chainId);
  const buyer = input.buyer.toLowerCase();
  progress("preparing");
  await requireChain(input.provider, chainId);
  const reader = input.reader ?? walletReader(input.provider, chainId);
  const ask: Ask = (method, params) => input.provider.request({ method, params });
  const kept = pendingNameRegistration(buyer, input.name);
  // One the wallet cancelled, or sent again under another hash, never gets a receipt: waiting for it wouldn't end.
  const found = kept && (await lookAtRegistration(chainId, kept, input.name, buyer));
  if (found === "confirmed" || found === "dropped") savePending(buyer, input.name, null);
  if (kept && found === "confirmed") return { status: "registered", originTxHash: kept, tokenId: nameTokenIdOf(input.name) };
  const approvalKey = `${chainId}:${buyer}`;
  const earlier = unconfirmedApprovals.get(approvalKey);
  // Looked at before the allowance is read: one that confirms in between shows in it, or still holds the next one back.
  const held = earlier && !(await hasEnded(input.provider, earlier.hash, { chainId, reader })) ? earlier : null;
  const hash = await submitNameWithMana(
    { chainId, buyer, name: input.name, reader },
    input.review,
    async (step, call) => {
      // A registration goes out once the allowance is there, and an approval after a clearing once nothing is allowed: the
      // earlier one did its part, whatever hash it ended under.
      const over = step === "register" || (step === "approve" && held?.step === "clear");
      if (held && !over) throw new NameApprovalPendingError(held.hash, held.step);
      unconfirmedApprovals.delete(approvalKey);
      progress(step === "clear" ? "clearing" : "awaiting-confirmation");
      const submitted = await sendTransaction(input.provider, { ...call, chainId, from: buyer, review: input.review });
      if (step === "register") {
        savePending(buyer, input.name, submitted);
        void learnNonce(ask, submitted).then(() => {
          if (pendingNameRegistration(buyer, input.name) === submitted) savePending(buyer, input.name, submitted);
        });
      } else unconfirmedApprovals.set(approvalKey, { hash: submitted, step });
      return submitted;
    },
    async (approval, step) => {
      if (step === "approve") progress("approving");
      try {
        await waitForReceipt(input.provider, approval, input.wait);
      } catch (e) {
        if (e instanceof TxPendingError) throw new NameApprovalPendingError(approval, step);
        unconfirmedApprovals.delete(approvalKey);
        throw e instanceof TxRevertedError ? new Error(APPROVAL_REVERTED, { cause: e }) : e;
      }
      unconfirmedApprovals.delete(approvalKey);
    },
    () => pendingNameRegistration(buyer, input.name),
  );
  progress("confirming");
  try {
    await waitForReceipt(input.provider, hash, input.wait);
  } catch (e) {
    if (e instanceof TxPendingError) {
      // Again, with its nonce if the wait was what learnt it.
      savePending(buyer, input.name, hash);
      return { status: "unconfirmed", originTxHash: hash };
    }
    savePending(buyer, input.name, null);
    throw e;
  }
  const tokenId = nameTokenIdOf(input.name);
  const owner = await readContract<string>(reader, network.nameRegistrar, registrarAbi, "ownerOf", [BigInt(tokenId)]);
  if (owner.toLowerCase() !== buyer) throw new Error("The transaction confirmed, but NAME ownership could not be verified. Retry to check it again.");
  savePending(buyer, input.name, null);
  return { status: "registered", originTxHash: hash, tokenId };
}
