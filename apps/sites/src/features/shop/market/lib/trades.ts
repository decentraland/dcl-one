// from: shop@94584a5c:app/src/lib/trades.ts, app/src/lib/buy.ts (cancelListing), app/src/lib/api.ts (postTrade, fetchTrade),
//       app/src/lib/trade-encoding.ts (getOnChainTrade); marketplace@f3956826:webapp/src/utils/trades.ts,
//       webapp/src/modules/bid/utils.ts (createBidTrade), webapp/src/modules/order/sagas.ts (createOrder)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { assertReviewLive, type ReviewToken } from "@shop/model/review";
import { encodeFunctionData, recoverTypedDataAddress, type Hex } from "viem";

import type { RefusedCall } from "@shop/checkout/lib/relay-refusal";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isShopApiError } from "@shop/api/client";
import { sameAddress } from "@shop/model/address";
import { isPolygon, type ChainId } from "@shop/model/chain";
import {
  COLLECTION_V2_ABI,
  collectionV2,
  ERC721_ABI,
  latestOffChainMarketplace,
  manaToken,
  MARKETPLACE_ABI,
  marketplaceForTrade,
  type ContractData,
} from "@shop/market/lib/contracts";
import { overBy } from "@shop/market/lib/sent";
import { MetaTransactionError, readNonce, sendMetaTransaction } from "./metaTx";
import { BlockFloors, newestBlock, readSince } from "./readSince";
import { readContract, rpc } from "./rpc";
import { bounded, chainSalt, declined, isTxPending, isTxReverted, EarlierMayRunError, OutcomeUnknownError, READ_TIMEOUT_MS, sendCall, signTypedData, TxPendingError, waitForReceipt, walletAccount, WalletAccountChangedError, walletRefused, type WaitOptions, minedBlock, waitForMined } from "./tx";
import { serialized } from "@web-core/approvalQueue";
import { shopClient } from "@play/shop/api";

export const TRADE_ASSET = { ERC20: 1, USD_PEGGED_MANA: 2, ERC721: 3, COLLECTION_ITEM: 4 } as const;
export type TradeAssetType = (typeof TRADE_ASSET)[keyof typeof TRADE_ASSET];

export type TradeType = "bid" | "public_nft_order" | "public_item_order";
export type TradeNetwork = "ETHEREUM" | "MATIC";

export type TradeAsset =
  | { assetType: typeof TRADE_ASSET.ERC20 | typeof TRADE_ASSET.USD_PEGGED_MANA; contractAddress: string; amount: string; extra: string }
  | { assetType: typeof TRADE_ASSET.ERC721; contractAddress: string; tokenId: string; extra: string }
  | { assetType: typeof TRADE_ASSET.COLLECTION_ITEM; contractAddress: string; itemId: string; extra: string };

export type TradeReceivedAsset = TradeAsset & { beneficiary: string };

export type ExternalCheck = { contractAddress: string; selector: string; value: string; required: boolean };

export type TradeChecks = {
  uses: number;
  expiration: number;
  effective: number;
  salt: string;
  contractSignatureIndex: number;
  signerSignatureIndex: number;
  allowedRoot: string;
  allowedProof?: string[] | null;
  externalChecks: ExternalCheck[];
};

export type TradeCreation = {
  signer: string;
  signature: string;
  type: TradeType;
  network: TradeNetwork;
  chainId: ChainId;
  checks: TradeChecks;
  sent: TradeAsset[];
  received: TradeReceivedAsset[];
};

export type Trade = TradeCreation & { id: string; contract: string; createdAt?: number };

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const toSeconds = (ms: number) => Math.floor(ms / 1000);

function pad32(hex: string): Hex {
  const body = (hex.startsWith("0x") ? hex.slice(2) : hex) || "0";
  if (body.length > 64) throw new Error(`not a 32-byte value: ${hex}`);
  return `0x${body.padStart(64, "0")}`;
}

function bytes(hex: string): Hex {
  return (hex && hex !== "" ? hex : "0x") as Hex;
}

export function valueForAsset(asset: TradeAsset): string {
  switch (asset.assetType) {
    case TRADE_ASSET.ERC721:
      return asset.tokenId;
    case TRADE_ASSET.COLLECTION_ITEM:
      return asset.itemId;
    case TRADE_ASSET.ERC20:
    case TRADE_ASSET.USD_PEGGED_MANA:
      return asset.amount;
    default:
      throw new Error(`Unsupported assetType ${String((asset as { assetType: unknown }).assetType)}`);
  }
}

export const OFFCHAIN_MARKETPLACE_TYPES = {
  Trade: [
    { name: "checks", type: "Checks" },
    { name: "sent", type: "AssetWithoutBeneficiary[]" },
    { name: "received", type: "Asset[]" },
  ],
  Asset: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
    { name: "beneficiary", type: "address" },
  ],
  AssetWithoutBeneficiary: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
  ],
  Checks: [
    { name: "uses", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "effective", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "contractSignatureIndex", type: "uint256" },
    { name: "signerSignatureIndex", type: "uint256" },
    { name: "allowedRoot", type: "bytes32" },
    { name: "externalChecks", type: "ExternalCheck[]" },
  ],
  ExternalCheck: [
    { name: "contractAddress", type: "address" },
    { name: "selector", type: "bytes4" },
    { name: "value", type: "bytes" },
    { name: "required", type: "bool" },
  ],
} as const;

export function generateTradeValues(trade: Omit<TradeCreation, "signature">) {
  return {
    checks: {
      uses: BigInt(trade.checks.uses),
      expiration: BigInt(toSeconds(trade.checks.expiration)),
      effective: BigInt(toSeconds(trade.checks.effective)),
      salt: pad32(trade.checks.salt),
      contractSignatureIndex: BigInt(trade.checks.contractSignatureIndex),
      signerSignatureIndex: BigInt(trade.checks.signerSignatureIndex),
      allowedRoot: pad32(trade.checks.allowedRoot || "0x"),
      externalChecks: (trade.checks.externalChecks ?? []).map((check) => ({
        contractAddress: check.contractAddress as Hex,
        selector: check.selector as Hex,
        value: bytes(check.value),
        required: check.required,
      })),
    },
    sent: trade.sent.map((a) => ({
      assetType: BigInt(a.assetType),
      contractAddress: a.contractAddress as Hex,
      value: BigInt(valueForAsset(a)),
      extra: bytes(a.extra),
    })),
    received: trade.received.map((a) => ({
      assetType: BigInt(a.assetType),
      contractAddress: a.contractAddress as Hex,
      value: BigInt(valueForAsset(a)),
      extra: bytes(a.extra),
      beneficiary: a.beneficiary as Hex,
    })),
  };
}

export function tradeDomain(marketplace: ContractData) {
  return { name: marketplace.name, version: marketplace.version, verifyingContract: marketplace.address, salt: chainSalt(marketplace.chainId) };
}

export function tradeTypedData(trade: Omit<TradeCreation, "signature">, marketplace: ContractData) {
  return { domain: tradeDomain(marketplace), types: OFFCHAIN_MARKETPLACE_TYPES, primaryType: "Trade", message: generateTradeValues(trade) };
}

/**
 * Whether `trade` was signed by its signer, for the marketplace it names on its own chain (an older one deployed there
 * included): the same terms with another signature, or for another marketplace or chain, are not. False on anything it
 * can't read.
 */
export async function signedBySigner(trade: Trade): Promise<boolean> {
  try {
    const marketplace = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
    if (!marketplace) return false;
    const recovered = await recoverTypedDataAddress({ ...tradeTypedData(trade, marketplace), signature: trade.signature as Hex } as Parameters<typeof recoverTypedDataAddress>[0]);
    return recovered.toLowerCase() === trade.signer.toLowerCase();
  } catch {
    return false;
  }
}

export async function readSignatureIndexes(
  marketplace: { chainId: ChainId; address: string },
  signer: string,
): Promise<{ contractSignatureIndex: number; signerSignatureIndex: number }> {
  const [contractIndex, signerIndex] = await Promise.all([
    readContract({ chainId: marketplace.chainId, address: marketplace.address, abi: MARKETPLACE_ABI, functionName: "contractSignatureIndex" }),
    readContract({
      chainId: marketplace.chainId,
      address: marketplace.address,
      abi: MARKETPLACE_ABI,
      functionName: "signerSignatureIndex",
      args: [signer],
    }),
  ]);
  return { contractSignatureIndex: Number(contractIndex as bigint), signerSignatureIndex: Number(signerIndex as bigint) };
}

export function randomSalt(): Hex {
  const bytes32 = new Uint8Array(32);
  crypto.getRandomValues(bytes32);
  return `0x${[...bytes32].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function networkOf(chainId: ChainId): TradeNetwork {
  return isPolygon(chainId) ? "MATIC" : "ETHEREUM";
}

export function usdCentsToUsdWei(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new RangeError("A price must be a positive whole number of cents");
  return (BigInt(cents) * 10n ** 16n).toString();
}

export type TradeDeps = {
  now?: () => number;
  salt?: () => Hex;
  readIndexes?: typeof readSignatureIndexes;
};

async function draft(
  signer: string,
  chainId: ChainId,
  type: TradeType,
  uses: number,
  expiresAtMs: number,
  sent: TradeAsset[],
  received: TradeReceivedAsset[],
  deps: TradeDeps,
): Promise<{ trade: Omit<TradeCreation, "signature">; marketplace: ContractData }> {
  const marketplace = latestOffChainMarketplace(chainId);
  const indexes = await (deps.readIndexes ?? readSignatureIndexes)(marketplace, signer);
  const now = (deps.now ?? Date.now)();
  if (!(expiresAtMs > now)) throw new RangeError("The expiration must be in the future");
  return {
    marketplace,
    trade: {
      signer,
      network: networkOf(chainId),
      chainId,
      type,
      checks: {
        uses,
        expiration: expiresAtMs,
        effective: now,
        salt: (deps.salt ?? randomSalt)(),
        contractSignatureIndex: indexes.contractSignatureIndex,
        signerSignatureIndex: indexes.signerSignatureIndex,
        allowedRoot: "0x",
        externalChecks: [],
      },
      sent,
      received,
    },
  };
}

async function sign(provider: Eip1193Provider, signer: string, built: Awaited<ReturnType<typeof draft>>, review: ReviewToken): Promise<TradeCreation> {
  // The draft's wait: the wallet may have moved while the signature indexes were read.
  await signerFor(provider, signer);
  const signature = await signTypedData(provider, signer, tradeTypedData(built.trade, built.marketplace), review);
  // The wallet's wait: a confirmation ended while it asked posts nothing.
  assertReviewLive(review);
  return { ...built.trade, signature };
}

/** The wallet's account, which signs a trade or a discount. `account`, the one that confirmed it: another one on the wallet throws WalletAccountChangedError, unprompted. */
export async function signerFor(provider: Eip1193Provider, account: string | undefined): Promise<string> {
  const signer = await walletAccount(provider);
  if (account && signer !== account.toLowerCase()) throw new WalletAccountChangedError();
  return signer;
}

export async function createManaListing(
  opts: { provider: Eip1193Provider; review: ReviewToken; account?: string; nft: { contractAddress: string; tokenId: string; chainId: ChainId }; priceWei: bigint; expiresAtMs: number; fingerprint?: string },
  deps: TradeDeps = {},
): Promise<TradeCreation> {
  if (opts.priceWei <= 0n) throw new RangeError("A listing needs a positive MANA price");
  const seller = await signerFor(opts.provider, opts.account);
  const built = await draft(
    seller,
    opts.nft.chainId,
    "public_nft_order",
    1,
    opts.expiresAtMs,
    [{ assetType: TRADE_ASSET.ERC721, contractAddress: opts.nft.contractAddress, tokenId: opts.nft.tokenId, extra: opts.fingerprint ?? "" }],
    [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(opts.nft.chainId).address, amount: opts.priceWei.toString(), extra: "", beneficiary: seller }],
    deps,
  );
  return sign(opts.provider, seller, built, opts.review);
}

/**
 * The uses a primary listing is signed with: at least one, whole. The listing's builder signs this and its confirmation
 * points confirm it, so a screen's count of units left (none, or a fraction from an API) can't differ from the order.
 */
export function primaryListingUses(uses: number | undefined): number {
  return Math.max(1, Math.floor(uses ?? 1));
}

export async function createPrimaryUsdPeggedListing(
  opts: { provider: Eip1193Provider; review: ReviewToken; account?: string; item: { contractAddress: string; itemId: string; chainId: ChainId }; usdCents: number; expiresAtMs: number; uses?: number },
  deps: TradeDeps = {},
): Promise<TradeCreation> {
  const creator = await signerFor(opts.provider, opts.account);
  const uses = primaryListingUses(opts.uses);
  const built = await draft(
    creator,
    opts.item.chainId,
    "public_item_order",
    uses,
    opts.expiresAtMs,
    [{ assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: opts.item.contractAddress, itemId: opts.item.itemId, extra: "" }],
    [
      {
        assetType: TRADE_ASSET.USD_PEGGED_MANA,
        contractAddress: manaToken(opts.item.chainId).address,
        amount: usdCentsToUsdWei(opts.usdCents),
        extra: "",
        beneficiary: creator,
      },
    ],
    deps,
  );
  return sign(opts.provider, creator, built, opts.review);
}

export async function createBidTrade(
  opts: {
    provider: Eip1193Provider;
    review: ReviewToken;
    account?: string;
    asset: { contractAddress: string; chainId: ChainId } & ({ tokenId: string } | { itemId: string });
    priceWei: bigint;
    expiresAtMs: number;
    fingerprint?: string;
  },
  deps: TradeDeps = {},
): Promise<TradeCreation> {
  if (opts.priceWei <= 0n) throw new RangeError("A bid needs a positive MANA amount");
  const bidder = await signerFor(opts.provider, opts.account);
  const received: TradeReceivedAsset =
    "tokenId" in opts.asset
      ? { assetType: TRADE_ASSET.ERC721, contractAddress: opts.asset.contractAddress, tokenId: opts.asset.tokenId, extra: opts.fingerprint ?? "", beneficiary: bidder }
      : { assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: opts.asset.contractAddress, itemId: opts.asset.itemId, extra: "", beneficiary: bidder };
  const built = await draft(
    bidder,
    opts.asset.chainId,
    "bid",
    1,
    opts.expiresAtMs,
    [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(opts.asset.chainId).address, amount: opts.priceWei.toString(), extra: "" }],
    [received],
    deps,
  );
  return sign(opts.provider, bidder, built, opts.review);
}

export function onChainTrade(trade: Trade, caller: string) {
  const values = generateTradeValues(trade);
  return {
    signer: trade.signer as Hex,
    signature: trade.signature as Hex,
    checks: {
      uses: values.checks.uses,
      expiration: values.checks.expiration,
      effective: values.checks.effective,
      salt: values.checks.salt,
      contractSignatureIndex: values.checks.contractSignatureIndex,
      signerSignatureIndex: values.checks.signerSignatureIndex,
      allowedRoot: values.checks.allowedRoot,
      allowedProof: (trade.checks.allowedProof ?? []).map((p) => pad32(p)),
      externalChecks: values.checks.externalChecks,
    },
    sent: values.sent.map((a) => ({ assetType: a.assetType, contractAddress: a.contractAddress, value: a.value, beneficiary: caller as Hex, extra: a.extra })),
    received: values.received.map((a) => ({
      assetType: a.assetType,
      contractAddress: a.contractAddress,
      value: a.value,
      beneficiary: a.beneficiary ?? (ZERO_ADDRESS as Hex),
      extra: a.extra,
    })),
  };
}

export class TradeNotFoundError extends Error {
  override name = "TradeNotFoundError";
  constructor(readonly tradeId: string) {
    super("fetchTrade 404");
  }
}

function unwrap<T>(body: unknown): T {
  const b = body as { ok?: boolean; data?: T; message?: string } | null;
  if (b && typeof b === "object" && "ok" in b) {
    if (b.ok === false) throw new Error(b.message ?? "The Shop refused the request");
    return b.data as T;
  }
  return body as T;
}

export async function fetchTrade(tradeId: string, signal?: AbortSignal): Promise<Trade> {
  try {
    return unwrap<Trade>(await shopClient().market.trade(tradeId, { signal }));
  } catch (e) {
    if (isShopApiError(e) && e.status === 404) throw new TradeNotFoundError(tradeId);
    throw e;
  }
}

/** `review`, when given, is read after the request is signed and right before it is sent (the Shop client). */
export async function postTrade(trade: TradeCreation, opts: { review?: ReviewToken } = {}): Promise<Trade> {
  const created = unwrap<Trade>(await shopClient().market.createTrade(trade, "dcl:marketplace", opts.review ? { review: opts.review } : undefined));
  if (!created?.id) throw new Error("The Shop returned a listing without an id");
  return created;
}

export async function hasApproval(opts: { contractAddress: string; chainId: ChainId; owner: string; operator?: string; block?: bigint }): Promise<boolean> {
  const operator = opts.operator ?? latestOffChainMarketplace(opts.chainId).address;
  return (await readContract({
    chainId: opts.chainId,
    address: opts.contractAddress,
    abi: ERC721_ABI,
    functionName: "isApprovedForAll",
    args: [opts.owner, operator],
    block: opts.block,
  })) as boolean;
}

/**
 * A marketplace permission this page asked for whose end it hasn't seen, per chain, owner, contract and operator: its hash,
 * and on Polygon the meta-transaction nonce it signed. While it may still confirm, the same permission isn't asked for with
 * a new one: on Ethereum that would cost a second fee, and on Polygon it is asked for again only at the nonce it signed, once
 * its hash was lost, so at most one of the two runs. It is over once its receipt says it mined or reverted, once the owner's
 * nonce is past it, or once the permission shows, whatever hash gave it. One whose send may have gone out without telling
 * its hash has none: on Polygon it keeps the nonce it signed and when, and on Ethereum it is over once nothing of the owner's
 * waits at the Shop's node. It lives in this page's memory.
 */
type PendingPermission = { hash?: string; nonce?: bigint; at?: number };
const pendingPermissions = new Map<string, PendingPermission>();
const permissionKey = (chainId: ChainId, owner: string, contractAddress: string, operator: string) => [chainId, owner, contractAddress, operator].join(":").toLowerCase();

/**
 * How long a node that reads the owner's nonce below the one a lost permission signed is taken to be behind. Past it, that
 * nonce may never have been the chain's (read from a node ahead, or in a block reorganized away), and the permission is
 * asked for as any other: at worst both run, and the second gives a permission that is already there.
 */
const LOST_NONCE_TRUST_MS = 120_000;

/**
 * The newest block at which this page saw each permission confirm. A node behind it still answers that it is missing, and
 * one asked for on that answer is a second one, with a second fee on Ethereum.
 */
const permissionFloors = new BlockFloors();

export function resetPendingPermissionsForTests(): void {
  pendingPermissions.clear();
  permissionFloors.clear();
}

/**
 * Whether an earlier permission has ended, read within `ms` each: its receipt, else the nonce it was relayed or sent with.
 * One with neither has ended once the owner's transactions all mined at the Shop's node: its pending count is its mined one.
 * A block that its receipt or its nonce names is the floor of the permission's next read. That last read is a best effort: a transaction the wallet sent through another node, not yet at the Shop's, reads as
 * ended (the permission may be asked for again, a second fee at worst), and any other transaction of the owner's still
 * pending there keeps the permission unknown until it mines.
 */
async function permissionEnded(chainId: ChainId, owner: string, contract: ContractData, key: string, record: PendingPermission, ms: number): Promise<boolean> {
  const { hash } = record;
  if (hash !== undefined) {
    try {
      const receipt = await bounded(rpc<{ status?: string; blockNumber?: string } | null>(chainId, "eth_getTransactionReceipt", [hash]), ms);
      if (receipt?.status === "0x1") permissionFloors.raise(key, minedBlock(receipt));
      if (receipt?.status === "0x1" || receipt?.status === "0x0") return true;
    } catch {
      // No answer in time: the nonce may still settle it.
    }
  }
  try {
    if (record.nonce !== undefined) {
      const head = await bounded(newestBlock(chainId), ms);
      if (head === null) return false;
      const used = (await bounded(readNonce(contract, owner, head), ms)) > record.nonce;
      if (used) permissionFloors.raise(key, head);
      return used;
    }
    if (hash !== undefined) {
      const by = await bounded(overBy((method, params) => rpc(chainId, method, params), hash), ms);
      permissionFloors.raise(key, by);
      return by !== null;
    }
    const count = (tag: string) => bounded(rpc<string>(chainId, "eth_getTransactionCount", [owner, tag]), ms).then(BigInt);
    const [mined, pending] = await Promise.all([count("latest"), count("pending")]);
    return pending === mined;
  } catch {
    return false;
  }
}

/** The marketplace's permission is missing and its owner wasn't shown what it covers, so it wasn't asked for: nothing was sent. */
export class ApprovalNotShownError extends Error {
  constructor() {
    super("The Marketplace's permission is needed first, and nothing was sent.");
    this.name = "ApprovalNotShownError";
  }
}

/**
 * Lets a marketplace move the owner's tokens of one contract: `operator`, the one an offer was signed for, or the newest,
 * where a new listing is signed. `onPosted`: the relay was handed the approval, which may land whatever it answers.
 * `account`: the owner who confirmed it. Another account on the wallet is asked nothing. Either way the send is bound to the
 * owner read first: a wallet that switched accounts since signs or sends nothing for it, and nothing is kept under another
 * owner's key. `shown: false`: the owner wasn't told what the permission covers, so a missing one throws
 * `ApprovalNotShownError` instead of being asked for. Once this page saw it confirm, no node behind that block tells that it is
 * missing (`readSince`): with none past it, the read fails and nothing is asked. `given`: the same, for one whose receipt
 * named no block, or that a plain read found held: it is read again for a few seconds before it counts as missing. `onMissing`: it is missing, whatever a caller
 * saw given before; told before `beforeAsk`, which may throw. `beforeAsk`: the permission is missing and is about to be asked for, or shown first;
 * the decision may have waited behind another one, so a caller reads again there what asking depends on, and throws to ask
 * for nothing; it is bounded like a read. `onAsk`: the wallet is about to be asked for it. Each read is bounded
 * (`wait.readTimeoutMs`): a wallet or a node that never answers fails it, with nothing sent. While a permission this page
 * asked for earlier may still confirm (`pendingPermissions`), it throws `TxPendingError` with that one's hash and asks for
 * nothing, unless the permission already shows. One whose hash it never learnt is asked for again at the nonce it was
 * relayed with, once the reads show it hasn't run (Polygon); otherwise it throws `OutcomeUnknownError`. One decision runs at
 * a time for each chain, owner, contract and operator: the next starts once the earlier one ended or kept its permission,
 * so two calls never both read it missing and ask for it twice. Resolves null when the wallet was asked nothing; otherwise
 * the hash of the permission it was asked for, or an empty string when the relay gave none: compare it with null, not by
 * truthiness. That hash may be of a transaction that reverted, when an earlier permission at the same nonce ran first and
 * gave it.
 */
export async function ensureApproval(opts: {
  provider: Eip1193Provider;
  review: ReviewToken;
  contractAddress: string;
  chainId: ChainId;
  operator?: ContractData;
  wait?: WaitOptions;
  onPosted?: () => void;
  onMissing?: () => void;
  beforeAsk?: () => Promise<void>;
  onAsk?: () => void;
  account?: string;
  shown?: boolean;
  given?: boolean;
  /** Its owner chose to send it from the wallet and pay the fee. Without it, on Polygon only the relay sends it. */
  paid?: boolean;
}): Promise<string | null> {
  const readTimeoutMs = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  const owner = await bounded(walletAccount(opts.provider), readTimeoutMs);
  if (opts.account !== undefined && owner !== opts.account.toLowerCase()) throw new WalletAccountChangedError();
  const operator = (opts.operator ?? latestOffChainMarketplace(opts.chainId)).address;
  const key = permissionKey(opts.chainId, owner, opts.contractAddress, operator);
  // No time limit: a later decision on the same permission waits for the earlier one, wallet prompt and relay included,
  // so the permission is never asked for twice at once.
  return serialized(key, (release) => decidePermission(opts, owner, operator, key, readTimeoutMs, release));
}

/** How often a permission that was confirmed is read before it counts as missing, and how far apart. */
const GIVEN_READS = 5;
const GIVEN_READ_GAP_MS = 1_000;

/** Whether a permission this page saw confirmed shows, asked again while it doesn't: the node that answers may be behind. */
async function shows(granted: () => Promise<boolean>, wait?: WaitOptions): Promise<boolean> {
  const sleep = wait?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let left = GIVEN_READS; ; await sleep(GIVEN_READ_GAP_MS)) {
    if (await granted()) return true;
    if (--left === 0) return false;
  }
}

async function decidePermission(
  opts: Parameters<typeof ensureApproval>[0],
  owner: string,
  operator: Hex,
  key: string,
  readTimeoutMs: number,
  release: () => void,
): Promise<string | null> {
  const bound = { account: owner, readTimeoutMs };
  const granted = () => readSince(opts.chainId, permissionFloors.get(key), (block) => hasApproval({ contractAddress: opts.contractAddress, chainId: opts.chainId, owner, operator, block }), readTimeoutMs, opts.wait?.sleep);
  const collection = collectionV2(opts.chainId, opts.contractAddress);
  const earlier = pendingPermissions.get(key);
  const forget = () => {
    if (earlier !== undefined && pendingPermissions.get(key) === earlier) pendingPermissions.delete(key);
  };
  // The nonce of a relayed permission whose answer was lost before its hash.
  const lostAt = earlier?.hash === undefined ? earlier?.nonce : undefined;
  // That nonce, once the reads show it is still to run: the permission is asked for again at it.
  let again: bigint | undefined;
  if (lostAt !== undefined) {
    // A meta-transaction runs at most once at the nonce it was signed with: signing it again at that nonce lets at most one
    // of the two through, so the permission is never given twice and nothing holds it until a reload. Asked again only once
    // both reads answer, the permission missing and the owner's nonce still that one: a read that fails, or a node behind
    // that nonce, tells neither, so it stays unknown, unless the permission shows.
    const read = await Promise.all([bounded(readNonce(collection, owner), readTimeoutMs), granted()]).catch(() => null);
    if (read === null) {
      if (!(await granted().catch(() => false))) throw new OutcomeUnknownError(undefined, true);
      forget();
      return null;
    }
    const [current, shows] = read;
    if (shows) {
      forget();
      return null;
    }
    if (current < lostAt && Date.now() - (earlier?.at ?? 0) < LOST_NONCE_TRUST_MS) throw new OutcomeUnknownError(undefined, true);
    if (current === lostAt) again = lostAt;
    // Past it: it can never run, and the permission is asked for as any other.
    else if (current > lostAt) forget();
    // Below it for longer than a node is taken to be behind: asked for as any other too, but its nonce is kept until a new
    // record replaces it, since an attempt that ends with nothing sent leaves a later call that may sign at it.
  } else if (earlier) {
    if (!(await permissionEnded(opts.chainId, owner, collection, key, earlier, readTimeoutMs))) {
      // Over once the permission shows, whatever hash gave it.
      if (await granted().catch(() => false)) {
        forget();
        return null;
      }
      if (earlier.hash !== undefined) throw new TxPendingError(earlier.hash, "The approval");
      // A send from the wallet whose hash it never learnt has no nonce to be asked for again at, and a second one would cost a
      // second fee: it stays unknown.
      throw new OutcomeUnknownError();
    }
    // Ended: it no longer holds another permission back.
    forget();
  }
  if (again === undefined && (opts.given && permissionFloors.get(key) === undefined ? await shows(granted, opts.wait) : await granted())) {
    // A lost one kept below its nonce holds nothing back once the permission shows.
    forget();
    return null;
  }
  opts.onMissing?.();
  // What rules the sale out is found before its owner is shown what to authorize for it, as before it is asked for.
  if (opts.beforeAsk) await bounded(opts.beforeAsk(), readTimeoutMs);
  if (opts.shown === false) throw new ApprovalNotShownError();
  opts.onAsk?.();
  const data = encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [operator, true] });
  let record: PendingPermission & { hash: string };
  if (isPolygon(opts.chainId) && !opts.paid) {
    // The nonce it signs is recorded with it: once the owner's nonce is past it, the permission can never run.
    const nonce = again ?? (await bounded(readNonce(collection, owner), readTimeoutMs));
    let posted = false;
    const posting = postingWith(() => {
      posted = true;
      opts.onPosted?.();
    });
    try {
      const hash = await sendMetaTransaction({ review: opts.review, provider: opts.provider, contract: collection, kind: "collection", functionData: data, nonce, fetchImpl: posting, ...bound });
      record = { hash, nonce };
    } catch (e) {
      // Refused once handed to the relay, or its answer lost: another meta-transaction at that nonce may have run meanwhile,
      // a lost one included, and given the permission. The wallet was asked, so this isn't null: a caller reads again what
      // the wait may have changed.
      if (posted && (await granted().catch(() => false))) {
        forget();
        return "";
      }
      // Handed to the relay, which didn't say it sent nothing: it may still run at that nonce.
      if (posted && !(e instanceof MetaTransactionError && e.notSent) && !(e instanceof EarlierMayRunError)) pendingPermissions.set(key, { nonce, at: Date.now() });
      throw e;
    }
  } else {
    let asked = false;
    const watched: Eip1193Provider = {
      request: (request) => {
        if (request.method === "eth_sendTransaction") asked = true;
        return opts.provider.request(request);
      },
    };
    try {
      const hash = await sendCall(watched, { review: opts.review,
        chainId: opts.chainId,
        to: opts.contractAddress,
        abi: ERC721_ABI,
        functionName: "setApprovalForAll",
        args: [operator, true],
        ...bound,
      });
      record = { hash };
    } catch (e) {
      // The wallet was asked and didn't say that nothing went out: it may have sent it, under a hash never told.
      if (asked && !walletRefused(e)) pendingPermissions.set(key, {});
      throw e;
    }
  }
  pendingPermissions.set(key, record);
  // The next decision on this permission may run now: it finds this one kept, and says so.
  release();
  try {
    const confirmed = await waitForMined(opts.chainId, record.hash, "The approval", opts.wait);
    if (pendingPermissions.get(key) === record) pendingPermissions.delete(key);
    permissionFloors.raise(key, confirmed.block);
    return confirmed.hash;
  } catch (e) {
    // Reverted: ended. Still pending (an unanswered read included): kept for the next decision to reconcile.
    if (!isTxPending(e) && pendingPermissions.get(key) === record) pendingPermissions.delete(key);
    // A meta-transaction reverts once another ran at its nonce, which may have given the permission.
    if (isPolygon(opts.chainId) && isTxReverted(e) && (await granted().catch(() => false))) return record.hash;
    throw e;
  }
}

export async function isMarketplaceMinter(opts: { contractAddress: string; chainId: ChainId }): Promise<boolean> {
  const marketplace = latestOffChainMarketplace(opts.chainId);
  return (await readContract({
    chainId: opts.chainId,
    address: opts.contractAddress,
    abi: COLLECTION_V2_ABI,
    functionName: "globalMinters",
    args: [marketplace.address],
  })) as boolean;
}

/**
 * Lets the marketplace mint the collection, unless it already can. `beforeEnable` runs once the write's own read finds
 * that it can't, before anything is signed: a screen that told the user no approval was needed throws there, so the
 * approval is never asked for on a confirmation that didn't show it. `account`: the one that confirmed it, as in `signerFor`.
 * `paid`: its owner chose to send it from the wallet and pay the fee.
 */
export async function ensureMinter(opts: { provider: Eip1193Provider; review: ReviewToken; account?: string; contractAddress: string; chainId: ChainId; wait?: WaitOptions; beforeEnable?: () => void; paid?: boolean }): Promise<string | null> {
  if (await isMarketplaceMinter(opts)) return null;
  opts.beforeEnable?.();
  const marketplace = latestOffChainMarketplace(opts.chainId);
  const call = { abi: COLLECTION_V2_ABI, functionName: "setMinters", args: [[marketplace.address], [true]] } as const;
  const from = { review: opts.review, provider: opts.provider, account: opts.account };
  const hash = opts.paid
    ? await sendCall(opts.provider, { ...from, chainId: opts.chainId, to: opts.contractAddress, ...call })
    : await sendMetaTransaction({ ...from, contract: collectionV2(opts.chainId, opts.contractAddress), kind: "collection", functionData: encodeFunctionData(call) });
  return waitForReceipt(opts.chainId, hash, "Enabling sales for this collection", opts.wait);
}

/** `gasless-only`: on Polygon the relay sends it, and nothing else does. `direct`: the wallet sends it, and its owner pays the fee. */
export type CancelMode = "gasless-only" | "direct";

export class GaslessCancelFailedError extends Error {
  override name = "GaslessCancelFailedError";
  constructor(readonly original: unknown) {
    super("The gasless cancellation was not confirmed");
  }
}

function tradeMarketplace(trade: Trade): ContractData {
  const found = marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId });
  if (!found) throw new Error(`The listing names ${trade.contract}, which is not a marketplace on chain ${trade.chainId}`);
  return found;
}

/** The relay's transport, telling when it is handed something. */
export const postingWith =
  (onPosted?: () => void): typeof fetch =>
  (...request) => {
    onPosted?.();
    return fetch(...request);
  };

/** `onPosted`: the relay was handed the signed cancellation, which may land whatever it answers. */
export async function cancelTrade(opts: { provider: Eip1193Provider; review: ReviewToken; trade: Trade; mode?: CancelMode; wait?: WaitOptions; reserveNonce?: (nonce: bigint) => void; onSubmitted?: (hash: string) => void; onPosted?: () => void }): Promise<string> {
  const { provider, trade, mode = "gasless-only" } = opts;
  const readTimeoutMs = opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS;
  const signer = await bounded(walletAccount(provider), readTimeoutMs);
  if (signer !== trade.signer.toLowerCase()) throw new WalletAccountChangedError();
  // Each send is that signer's, read again right before it: a wallet that moves to another account sends nothing.
  const bound = { account: signer, readTimeoutMs };
  const marketplace = tradeMarketplace(trade);
  const args = [[onChainTrade(trade, signer)]] as const;
  if (isPolygon(trade.chainId) && mode !== "direct") {
    try {
      const data = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args });
      const nonce = opts.reserveNonce ? await bounded(readNonce(marketplace, signer), readTimeoutMs) : undefined;
      if (nonce !== undefined) opts.reserveNonce?.(nonce);
      const hash = await sendMetaTransaction({ review: opts.review, provider, contract: marketplace, kind: "offchain", functionData: data, nonce, fetchImpl: postingWith(opts.onPosted), ...bound });
      opts.onSubmitted?.(hash);
      return await waitForReceipt(trade.chainId, hash, "The cancellation", opts.wait);
    } catch (e) {
      if (declined(e)) throw e;
      throw new GaslessCancelFailedError(e);
    }
  }
  // sendCall reads the wallet's network itself, within the read bound: a wallet that never answers ends the cancellation unsent.
  const hash = await sendCall(provider, { review: opts.review, chainId: trade.chainId, to: marketplace.address, abi: MARKETPLACE_ABI, functionName: "cancelSignature", args, ...bound });
  opts.onSubmitted?.(hash);
  return waitForReceipt(trade.chainId, hash, "The cancellation", opts.wait);
}

export const cancelListing = cancelTrade;

export async function acceptTrade(opts: {
  provider: Eip1193Provider;
  /** The buyer's confirmation (`@shop/model/review`): read right before the wallet is asked. */
  review: ReviewToken;
  trade: Trade;
  wait?: WaitOptions;
  onSubmitted?: (hash: string) => void;
  /** The buyer the purchase is bound to: the trade names it, and a wallet on another account sends nothing. */
  buyer?: string;
  /** All three `sendCall`'s. */
  tellsUnread?: boolean;
  check?: () => Promise<void>;
  onAsk?: () => void;
}): Promise<string> {
  // A bid is held to its row by its own caller (`purchase/bids`); a listing is sent only as a plain sale.
  if (opts.trade.type !== "bid" && !plainListing(opts.trade)) throw new ListingMismatchError();
  const caller = opts.buyer?.toLowerCase() ?? (await walletAccount(opts.provider));
  const marketplace = tradeMarketplace(opts.trade);
  const hash = await sendCall(opts.provider, { review: opts.review,
    chainId: opts.trade.chainId,
    to: marketplace.address,
    abi: MARKETPLACE_ABI,
    functionName: "accept",
    args: [[onChainTrade(opts.trade, caller)]],
    ...(opts.buyer ? { account: caller, readTimeoutMs: opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS } : {}),
    tellsUnread: opts.tellsUnread,
    check: opts.check,
    onAsk: opts.onAsk,
  });
  opts.onSubmitted?.(hash);
  return waitForReceipt(opts.trade.chainId, hash, "The trade", opts.wait);
}

/** `account` accepting `trade`, as the relay or its wallet sends it. */
export function acceptCall(trade: Trade, account: string): RefusedCall {
  const from = account.toLowerCase();
  return { chainId: trade.chainId, from, to: tradeMarketplace(trade).address, data: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, from)]] }) };
}

/**
 * Accepts a signed offer for `account`, the token's owner, through the relay alone, with no network fee: an email account's
 * wallet sends nothing itself. `onPosted`: the relay was handed the signed acceptance, which may land whatever it answers.
 */
export async function relayAcceptTrade(opts: { provider: Eip1193Provider; review: ReviewToken; trade: Trade; account: string; wait?: WaitOptions; onPosted?: () => void; onSubmitted?: (hash: string) => void }): Promise<string> {
  const { trade } = opts;
  if (!isPolygon(trade.chainId)) throw new Error("The relay accepts offers only on Polygon.");
  const { from: account, data } = acceptCall(trade, opts.account);
  const hash = await sendMetaTransaction({
    review: opts.review,
    provider: opts.provider,
    contract: tradeMarketplace(trade),
    kind: "offchain",
    functionData: data,
    fetchImpl: postingWith(opts.onPosted),
    account,
    readTimeoutMs: opts.wait?.readTimeoutMs ?? READ_TIMEOUT_MS,
  });
  opts.onSubmitted?.(hash);
  return waitForReceipt(trade.chainId, hash, "The trade", opts.wait);
}

type PriceLeg = Extract<TradeAsset, { amount: string }>;
type SoldLeg = Exclude<TradeAsset, { amount: string }>;

/** The leg when it is a price the Shop reads: MANA of the trade's network, or USD paid in it, with nothing attached. */
function manaLeg(leg: TradeAsset | undefined, chainId: ChainId): PriceLeg | null {
  if (!leg || (leg.assetType !== TRADE_ASSET.ERC20 && leg.assetType !== TRADE_ASSET.USD_PEGGED_MANA) || !leg.amount || !/^(0x)?$/i.test(leg.extra ?? "")) return null;
  let mana: string;
  try {
    mana = manaToken(chainId).address;
  } catch {
    return null;
  }
  return sameAddress(leg.contractAddress, mana) ? leg : null;
}

/** Whether two decimal ids are the same number. */
function sameId(a: string, b: string): boolean {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
}

/**
 * A listing as the Shop shows and buys it: the seller gives one token or item and receives one price, in the MANA of the
 * trade's network or in USD paid in that MANA. `token`: the one its page shows, which it has to sell. Null for a bid and for
 * a trade of any other shape: the marketplace takes whatever the trade says, so such a one is neither priced nor sent.
 */
export function plainListing(trade: Pick<TradeCreation, "type" | "chainId" | "sent" | "received">, token?: { contractAddress: string; tokenId: string }): { sold: SoldLeg; price: PriceLeg } | null {
  if (trade.type === "bid" || trade.sent?.length !== 1 || trade.received?.length !== 1) return null;
  const sold = trade.sent[0]!;
  const price = manaLeg(trade.received[0], trade.chainId);
  if (!price || (sold.assetType !== TRADE_ASSET.ERC721 && sold.assetType !== TRADE_ASSET.COLLECTION_ITEM)) return null;
  if (token && (sold.assetType !== TRADE_ASSET.ERC721 || !sameAddress(sold.contractAddress, token.contractAddress) || !sameId(sold.tokenId, token.tokenId))) return null;
  return { sold, price };
}

/** The listing to buy isn't a plain sale of the item shown, for MANA. Nothing was asked of the wallet. */
export class ListingMismatchError extends Error {
  override name = "ListingMismatchError";
  constructor() {
    super("This listing isn't a plain sale of this item for MANA, so nothing was sent. Refresh the page and review it again.");
  }
}

export function tradePrice(trade: Pick<TradeCreation, "received" | "sent" | "type" | "chainId">): { kind: "mana"; wei: bigint } | { kind: "usdPegged"; usdWei: bigint } | null {
  const leg = trade.type === "bid" ? (trade.sent.length === 1 ? manaLeg(trade.sent[0], trade.chainId) : null) : (plainListing(trade)?.price ?? null);
  if (!leg) return null;
  if (leg.assetType === TRADE_ASSET.USD_PEGGED_MANA) return { kind: "usdPegged", usdWei: BigInt(leg.amount) };
  return { kind: "mana", wei: BigInt(leg.amount) };
}

/** The amount of `price`, in its own currency. */
export const priceAmount = (price: { kind: "mana"; wei: bigint } | { kind: "usdPegged"; usdWei: bigint }): bigint => (price.kind === "mana" ? price.wei : price.usdWei);

export function isResaleTrade(trade: Pick<TradeCreation, "sent" | "type">): boolean {
  return trade.type === "public_nft_order" || trade.sent.some((a) => a.assetType === TRADE_ASSET.ERC721);
}

