// What an email account's in-app wallet will sign. Nothing asks the account before that wallet signs, so the page decides
// for it: EIP-712 data whose domain binds one of Decentraland's contracts on Polygon (Amoy on the test network), and
// nothing else. A Shop purchase, a resale, a bid and a creator's collection all sign for one of those, and only there can
// the account act, since it holds no gas anywhere.
//
// This decides which contract and chain a signature can be used on, not what the signed call does there.

import { isDecentralandCollection, trustedRpc, type RpcCall } from "../creators/chain/collectionFactories";
import { isRegistryContract } from "../creators/chain/contracts";
import { contractAt } from "../shop/checkout/chain/contracts";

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

// Every ERC721CollectionV2 shares this domain; only a factory lookup tells one of Decentraland's from a copy.
const COLLECTION_DOMAIN = { name: "Decentraland Collection", version: "2" } as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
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

/**
 * The check the in-app wallet runs before it signs. `rpc` reads the collection factories (the node's own RPC, never a
 * wallet's); a collection they confirm is remembered for the page's life, a failed lookup is not.
 */
export function managedTypedDataCheck(rpc: () => RpcCall = lazyTrustedRpc()): ManagedTypedDataCheck {
  const collections = new Set<string>();
  return async (typedData) => {
    const { domain, chainId, contract } = readDomain(typedData);
    if (contractAt(chainId, contract) || isRegistryContract(chainId, contract)) return;
    if (domain.name !== COLLECTION_DOMAIN.name || domain.version !== COLLECTION_DOMAIN.version) {
      refuse("The in-app wallet signs only for Decentraland's contracts.");
    }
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
