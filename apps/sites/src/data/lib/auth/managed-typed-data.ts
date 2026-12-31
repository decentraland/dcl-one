// What an email account's in-app wallet will sign. Nothing asks the account before that wallet signs, so the page decides
// for it: EIP-712 data whose domain binds one of Decentraland's contracts on Polygon (Amoy on the test network), and
// nothing else. A Shop purchase, a resale, a bid and a creator's collection all sign for one of those. An offer on a token on
// Ethereum is the one thing signed elsewhere: it never comes here, and has a signer and a check of its own
// (`features/shop/market/ethereum/offerSigner.ts`).
//
// It also reads the call a meta-transaction signs where that call alone could hand the account's assets to someone else.
// MANA is only approved, and only to a contract that spends it for a purchase, a bid or a creator's fee, up to a bound
// no purchase or fee comes near, or in full to one that sells for MANA, as the Shop's Authorize step asks. An NFT is
// approved only to one of those contracts, and moved only from the account's own address. The older venues (the legacy
// marketplace, its bids, the rentals) are not among them: the Shop offers them to browser wallets only, so an email
// account approves none of them, and only revokes what it may have approved there. From their order books it only takes
// the account's own listing down.
// Every NFT of a collection is approved only to the chain's current off-chain marketplace, and only on a collection a
// Decentraland factory deployed, whatever else its address is.
// A call that buys, sells, bids, moves an NFT or approves all of them is signed only as the account confirmed it
// (`shop-wallet.ts`).

import { decodeFunctionData, maxUint256, parseAbi, toFunctionSelector, type Hex } from "viem";

import { isOrderMarketplace, latestOffChainMarketplace } from "@shop/market/lib/contracts";

import { isDecentralandCollection, trustedRpc, type RpcCall } from "../creators/chain/collectionFactories";
import { ContractName, getContract, isRegistryContract } from "../creators/chain/contracts";
import { chainContracts, contractAt, type ContractInfo } from "../shop/checkout/chain/contracts";

import { WalletError } from "./wallet";

/** Resolves when the in-app wallet may sign `typedData`; rejects with a 4100 `WalletError` otherwise. */
export type ManagedTypedDataCheck = (typedData: unknown) => Promise<void>;

// The EIP712Domain fields and their types. The domain must declare each field it uses, typed as here: a field the type
// leaves out is not hashed, so a domain that drops `verifyingContract` or the chain would bind neither.
const DOMAIN_FIELDS: ReadonlyMap<string, string> = new Map([
  ["name", "string"],
  ["version", "string"],
  ["chainId", "uint256"],
  ["verifyingContract", "address"],
  ["salt", "bytes32"],
]);

// Polygon, and Amoy, its test network.
const SIGNING_CHAINS: ReadonlySet<bigint> = new Set([137n, 80002n]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// Every ERC721CollectionV2 shares this domain; only a factory lookup tells one of Decentraland's from a copy.
const COLLECTION_DOMAIN = { name: "Decentraland Collection", version: "2" } as const;

// The calls that hand over an asset or move one. `approve` is ERC20's and ERC721's alike (same selector); the batch
// transfers are ERC721CollectionV2's.
const OPERATIONS = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function batchTransferFrom(address from, address to, uint256[] tokenIds)",
  "function safeBatchTransferFrom(address from, address to, uint256[] tokenIds, bytes data)",
]);
const CANCEL_ORDER = toFunctionSelector("cancelOrder(address,uint256)");
const SELECTORS: ReadonlySet<string> = new Set(OPERATIONS.map((item) => toFunctionSelector(item)));

// One billion MANA, in wei. A bid, a fee and a purchase paid in Credits and MANA approve exactly what they need, far below
// it. Above it only the Shop's Authorize step asks: for MaxUint256, to a contract purchases are made on (`isSaleVenue`).
const MANA_ALLOWANCE_CEILING = 10n ** 27n;

// The registry's contracts that take MANA from the account: a creator's publication fee and third-party slots, and
// the venues a creator's sale goes through. The rest (the committee, the forwarder, the oracle, the factories, the
// coupon managers) take no allowance.
const REGISTRY_SPENDERS = [
  ContractName.CollectionManager,
  ContractName.ThirdPartyRegistry,
  ContractName.CollectionStore,
  ContractName.CreditsManager,
  ContractName.OffChainMarketplace,
  ContractName.OffChainMarketplaceV2,
  ContractName.OffChainMarketplaceV3,
] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX = /^0x([0-9a-fA-F]{2})*$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const CHAIN_ID = /^(0x[0-9a-fA-F]+|[0-9]+)$/;

function refuse(message: string): never {
  throw new WalletError(message, 4100);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The domain's fields that carry a value: JSON drops an undefined one before any signer sees it. */
function presentKeys(domain: Record<string, unknown>): string[] {
  return Object.keys(domain).filter((key) => domain[key] !== undefined);
}

/** The domain's chain: its `chainId`, its `salt` (where Decentraland's meta-transactions carry it), or both when they agree. */
function domainChain(domain: Record<string, unknown>): number {
  const chains: bigint[] = [];
  if (domain.chainId !== undefined) {
    const id = domain.chainId;
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) chains.push(BigInt(id));
    else if (typeof id === "string" && CHAIN_ID.test(id)) chains.push(BigInt(id));
    else refuse("The in-app wallet signs only typed data that names its chain.");
  }
  if (domain.salt !== undefined) {
    if (typeof domain.salt !== "string" || !WORD.test(domain.salt)) refuse("The in-app wallet signs only typed data that names its chain.");
    chains.push(BigInt(domain.salt));
  }
  const [chain] = chains;
  if (chain === undefined) refuse("The in-app wallet signs only typed data that names its chain.");
  if (chains.some((other) => other !== chain) || !SIGNING_CHAINS.has(chain)) refuse("The in-app wallet signs only on Polygon.");
  return Number(chain);
}

/** The domain, read strictly: declared field for field, with a contract and a chain. */
function readDomain(typedData: unknown): { domain: Record<string, unknown>; chainId: number; contract: string } {
  if (!isRecord(typedData) || !isRecord(typedData.domain) || !isRecord(typedData.types)) {
    refuse("The in-app wallet signs only EIP-712 typed data.");
  }
  const { domain, types } = typedData;
  const declared = types.EIP712Domain;
  if (!Array.isArray(declared)) refuse("The in-app wallet signs only typed data that declares its domain.");
  const names = new Set<string>();
  for (const field of declared) {
    if (!isRecord(field) || typeof field.name !== "string" || DOMAIN_FIELDS.get(field.name) !== field.type || names.has(field.name)) {
      refuse("The in-app wallet signs only typed data that declares its domain.");
    }
    names.add(field.name);
  }
  const keys = presentKeys(domain);
  if (keys.length !== names.size || keys.some((key) => !names.has(key))) {
    refuse("The in-app wallet signs only typed data that declares its domain.");
  }
  const contract = domain.verifyingContract;
  if (typeof contract !== "string" || !ADDRESS.test(contract)) refuse("The in-app wallet signs only for a contract.");
  return { domain, chainId: domainChain(domain), contract: contract.toLowerCase() };
}

function registryAddress(name: ContractName, chainId: number): string | null {
  try {
    return getContract(name, chainId).address.toLowerCase();
  } catch {
    return null;
  }
}

function isMana(chainId: number, address: string): boolean {
  const wanted = address.toLowerCase();
  return chainContracts(chainId)?.mana?.address === wanted || registryAddress(ContractName.MANAToken, chainId) === wanted;
}

/**
 * Whether `address` is a contract the account may approve on `chainId`: one that spends MANA, or moves an NFT, only for
 * a purchase, a bid, a listing or a fee the account signs for. The Shop's current CreditsManager, never the one it
 * replaced; the store and the off-chain marketplaces, never the older venues (the legacy marketplace, its bids, the
 * rentals), which the Shop offers browser wallets alone. Revoking needs no spender here: a zero MANA allowance, an NFT's
 * approval cleared to the zero address, or `setApprovalForAll(operator, false)` grants nothing, so `checkOperation` signs
 * it for any address, the replaced CreditsManager and the older venues included.
 */
function isSpender(chainId: number, address: string): boolean {
  const wanted = address.toLowerCase();
  const book = chainContracts(chainId);
  const shop: (ContractInfo | null | undefined)[] = book ? [book.creditsManager, book.collectionStore, ...book.offChainMarketplaces] : [];
  if (shop.some((contract) => contract?.address === wanted)) return true;
  return REGISTRY_SPENDERS.some((name) => registryAddress(name, chainId) === wanted);
}

/**
 * Whether purchases in MANA are made on `address`: the store, or an off-chain marketplace (an older one still settles the
 * orders signed for it). The Shop's Authorize step approves MANA in full to these alone (`encodeAuthorizationCall`), once
 * for every later purchase there.
 */
function isSaleVenue(chainId: number, address: string): boolean {
  const wanted = address.toLowerCase();
  const book = chainContracts(chainId);
  return book !== null && [book.collectionStore, ...book.offChainMarketplaces].some((contract) => contract?.address === wanted);
}

/**
 * The call field a MetaTransaction type declares, when the type is exactly Decentraland's: nonce, from, and the call
 * under one of its two names. Only the declared field is signed, so it is the one read.
 */
function declaredCall(type: unknown): "functionSignature" | "functionData" | null {
  if (!Array.isArray(type) || type.length !== 3) return null;
  const [nonce, from, call] = type as unknown[];
  if (!isRecord(nonce) || nonce.name !== "nonce" || nonce.type !== "uint256") return null;
  if (!isRecord(from) || from.name !== "from" || from.type !== "address") return null;
  if (!isRecord(call) || call.type !== "bytes" || (call.name !== "functionSignature" && call.name !== "functionData")) return null;
  return call.name;
}

/** The call a meta-transaction signs, with who signs it, or null for typed data of another kind (a trade, an order). */
function metaTransactionCall(typedData: Record<string, unknown>): { from: string; data: Hex } | null {
  if (typedData.primaryType !== "MetaTransaction") return null;
  const field = isRecord(typedData.types) ? declaredCall(typedData.types.MetaTransaction) : null;
  const message = typedData.message;
  if (!field || !isRecord(message)) refuse("The in-app wallet signs only calls it can read.");
  const data = message[field];
  if (typeof data !== "string" || !HEX.test(data) || typeof message.from !== "string" || !ADDRESS.test(message.from)) {
    refuse("The in-app wallet signs only calls it can read.");
  }
  return { from: message.from.toLowerCase(), data: data as Hex };
}

/**
 * Refuses a call that would hand the account's MANA or NFTs to anyone but Decentraland's contracts. True for a grant of
 * every NFT of the contract (`setApprovalForAll(operator, true)`), which only a collection a factory deployed may sign.
 */
function checkOperation(typedData: Record<string, unknown>, chainId: number, contract: string): boolean {
  const call = metaTransactionCall(typedData);
  const mana = isMana(chainId, contract);
  if (!call) {
    if (mana) refuse("The in-app wallet signs only MANA approvals for Decentraland's contracts.");
    return false;
  }
  const selector = call.data.slice(0, 10).toLowerCase();
  if (!SELECTORS.has(selector)) {
    if (mana) refuse("The in-app wallet signs only MANA approvals for Decentraland's contracts.");
    return false;
  }
  let decoded: ReturnType<typeof decodeFunctionData<typeof OPERATIONS>>;
  try {
    decoded = decodeFunctionData({ abi: OPERATIONS, data: call.data });
  } catch {
    refuse("The in-app wallet signs only calls it can read.");
  }
  switch (decoded.functionName) {
    case "approve": {
      // ERC721's approve(to, tokenId) shares the selector: the same spenders, and the bound only for MANA.
      const [spender, amount] = decoded.args;
      // A revocation grants nothing: MANA's allowance set to zero, or an NFT's approval cleared to the zero address. (On
      // an NFT the second argument is a token id, so a zero there is token #0, not a revocation.)
      if (mana ? amount === 0n : spender.toLowerCase() === ZERO_ADDRESS) return false;
      if (!isSpender(chainId, spender)) refuse("The in-app wallet approves only Decentraland's contracts.");
      if (mana && amount > MANA_ALLOWANCE_CEILING && !(amount === maxUint256 && isSaleVenue(chainId, spender))) {
        refuse("The in-app wallet approves only what one purchase or fee needs.");
      }
      return false;
    }
    case "setApprovalForAll": {
      const [operator, approved] = decoded.args;
      if (mana) refuse("The in-app wallet approves only Decentraland's contracts.");
      if (!approved) return false;
      // A listing's or an offer's acceptance's (`resaleAuthority.ts`), to the chain's current marketplace only: an offer on
      // an older marketplace stays refused here, and its screen says so before it asks for anything.
      if (operator.toLowerCase() !== latestOffChainMarketplace(chainId).address) refuse("The in-app wallet approves only Decentraland's contracts.");
      return true;
    }
    default: {
      // The transfers, single and batch: only the account's own NFTs, wherever the account sends them. (The in-app
      // wallet signs a transfer only for a recipient and an item the account confirmed: shop-wallet.ts.)
      if (mana || decoded.args[0].toLowerCase() !== call.from) refuse("The in-app wallet moves only the account's own items.");
      return false;
    }
  }
}

/**
 * The check the in-app wallet runs before it signs. `rpc` reads the collection factories (the node's own RPC, never a
 * wallet's); a collection they confirm is remembered for the page's life, a failed lookup is not.
 */
export function managedTypedDataCheck(rpc: () => RpcCall = lazyTrustedRpc()): ManagedTypedDataCheck {
  const collections = new Set<string>();
  return async (typedData) => {
    const { domain, chainId, contract } = readDomain(typedData);
    // The call first: a refused one needs no collection lookup.
    const grant = checkOperation(typedData as Record<string, unknown>, chainId, contract);
    // A grant of every NFT is signed only on a collection, which only a factory proves, even at a contract's address.
    if (!grant && (contractAt(chainId, contract) || isRegistryContract(chainId, contract))) return;
    // The first Polygon marketplace is in neither table: the Shop only takes listings down from it.
    if (isOrderMarketplace(chainId, contract) && metaTransactionCall(typedData as Record<string, unknown>)?.data.slice(0, 10).toLowerCase() === CANCEL_ORDER) return;
    if (domain.name !== COLLECTION_DOMAIN.name || domain.version !== COLLECTION_DOMAIN.version) {
      refuse("The in-app wallet signs only for Decentraland's contracts.");
    }
    // A collection takes only meta-transactions. Typed data of another kind on its domain names a call none of the
    // checks above read, so it is refused rather than left to the signer to honour its primary type.
    if ((typedData as Record<string, unknown>).primaryType !== "MetaTransaction") refuse("The in-app wallet signs only calls it can read.");
    const key = `${chainId}:${contract}`;
    if (collections.has(key)) return;
    let found: boolean;
    try {
      found = await isDecentralandCollection(contract, chainId, rpc());
    } catch {
      refuse("The in-app wallet couldn't check this collection. Try again.");
    }
    if (!found) refuse("The in-app wallet signs only for Decentraland's contracts.");
    collections.add(key);
  };
}

function lazyTrustedRpc(): () => RpcCall {
  let rpc: RpcCall | null = null;
  return () => (rpc ??= trustedRpc());
}
