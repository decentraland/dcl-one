// from: auth@e081cc6:src/components/Pages/RequestPage/classifyRequest.ts (classifyTransaction, classifyTypedData,
//       describeClassification: the kinds, reasons and branding), src/shared/auth/metaTransactionTypedData.ts (the two
//       MetaTransaction structs, parseChainId), src/shared/auth/decentralandContracts.ts (the registry lookup by chain).
// decentraland/auth is Apache-2.0.
// What `Request classified` says of a request, in upstream's words: read off the request alone, as upstream's classifier
// reads it, never off what the page then shows (a tip's place or a gift's item that couldn't be fetched, a credits
// purchase whose charge couldn't be checked), so the same request is described the same way on both sites. Kinds,
// registry contract names, function names, statuses and reasons only, never a payload or an address. Analytics only:
// nothing here decides what the page shows, signs or sends.
import { hashTypedData, type Abi } from "viem";

import type { RequestSummary } from "@/features/auth/telemetry";
import { ContractName, getContract, replacedCreditsManagers } from "@/data/lib/creators/chain/contracts";
import { COLLECTION_STORE_ABI, CREDITS_MANAGER_ABI, MARKETPLACE_ABI } from "@shop/checkout/chain/abi";

import { COLLECTION_ABI, MANA_ABI } from "./auth-relay-abis";
import { creditsManager, readCreditsMetaTransaction, recognizeCreditsPurchase } from "./auth-credits-purchase";
import { AMOY, decodeCanonicalCall, POLYGON } from "./auth-relay-contracts";
import { buildTransactionParams, isRecord } from "./auth-request-params";
import { RefusedDecentralandCall, type TransactionRoute } from "./auth-request-route";

const ETHEREUM = 1;
const RELAY_CHAINS: ReadonlySet<number> = new Set([POLYGON, AMOY]);
const SEPOLIA = 11155111;
/** The chains upstream reviews a call on, and so the only ones a Decentraland contract is looked up on. */
const SUPPORTED_CHAINS: readonly number[] = [ETHEREUM, SEPOLIA, POLYGON, AMOY];

/** Upstream's registry names for the two contracts the page relays to. */
const RELAYED_CONTRACT_NAMES = { mana: "MANAToken", collection: "ERC721CollectionV2" } as const;
/** Upstream's branding: a relayed MANA transfer may be a tip, a relayed collection transfer a gift. */
const RELAYED_BRANDING = { mana: "tip", collection: "gift_candidate" } as const;

/**
 * A Decentraland contract: its registry name, its ABI and, where it verifies meta-transactions, the EIP-712 domain and
 * MetaTransaction struct it hashes.
 */
type KnownContract = {
  name: string;
  abi: Abi;
  domain?: { name: string; version: string; calldataField: "functionSignature" | "functionData" };
};

/**
 * Fuller ABIs than the registry's, which holds only the functions this site calls itself: a call to one of these
 * contracts is named by its function wherever one of them declares it.
 */
const FULLER_ABIS: Partial<Record<string, Abi>> = {
  MANAToken: MANA_ABI,
  CreditsManager: CREDITS_MANAGER_ABI as Abi,
  CollectionStore: COLLECTION_STORE_ABI as Abi,
  OffChainMarketplace: MARKETPLACE_ABI as Abi,
  OffChainMarketplaceV2: MARKETPLACE_ABI as Abi,
  OffChainMarketplaceV3: MARKETPLACE_ABI as Abi,
};

/** A known contract's call, read against its fuller ABI first, then the registry's. */
function decodeKnownCall(contract: KnownContract, data: string) {
  const fuller = FULLER_ABIS[contract.name];
  return (fuller && decodeCanonicalCall(fuller, data)) || decodeCanonicalCall(contract.abi, data);
}

export type DescribeContext = {
  /** The account the request is for. */
  signer: string;
  /** The chain this site relays meta-transactions on (relayChainFor). */
  relayChainId: number;
  /** Whether `address` has no code on `chainId`, read from a trusted RPC. */
  isWithoutCode: (address: string, chainId: number) => Promise<boolean>;
  /**
   * The chain the reader's wallet sends on, when the page knows it. The wallet gets a transaction without its `chainId`
   * (buildWalletRequest), so it sends on its own chain: without this a plain transfer's recipient stays unverified.
   */
  walletChainId?: number | null;
  /** Whether a Decentraland collection factory deployed `address` on `chainId`. */
  isCollection: (address: string, chainId: number) => Promise<boolean>;
  /** Now, in unix seconds, for a credits purchase's expiry. */
  nowSeconds?: number;
};

/** The Decentraland contract this site's registry has at `address` on `chainId`, by upstream's name; null if none. */
function registryContract(address: string, chainId: number): KnownContract | null {
  const wanted = address.toLowerCase();
  if (replacedCreditsManagers(chainId).includes(wanted)) return { name: ContractName.CreditsManager, abi: [] };
  for (const name of Object.keys(ContractName) as ContractName[]) {
    try {
      const contract = getContract(name, chainId);
      if (contract.address.toLowerCase() === wanted) {
        return {
          name,
          abi: contract.abi as Abi,
          // Only a deployment the registry marks as executing meta-transactions, on a chain that relays them, has one.
          ...(contract.metaTransaction && RELAY_CHAINS.has(chainId)
            ? { domain: { name: contract.name, version: contract.version, calldataField: contract.metaTransaction } }
            : {}),
        };
      }
    } catch {
      // Not deployed on this chain.
    }
  }
  return null;
}

/**
 * The Decentraland contract at `address` on `chainId`: the registry, then, on the relay chain alone, a factory
 * collection. Throws when the collection lookup couldn't answer: upstream classifies nothing then.
 */
async function knownContract(address: string, chainId: number, context: DescribeContext): Promise<KnownContract | null> {
  const known = registryContract(address, chainId);
  if (known || chainId !== context.relayChainId) return known;
  return (await context.isCollection(address, chainId)) ? {
        name: "ERC721CollectionV2",
        abi: COLLECTION_ABI as Abi,
        domain: { name: "Decentraland Collection", version: "2", calldataField: "functionSignature" },
      }
    : null;
}

/** A positive chain id from a domain field (hex or decimal string, number or bigint). */
function parseChainId(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return undefined;
  try {
    const parsed = Number(BigInt(value));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The chain an `eth_sendTransaction` names, or null. */
function requestedChain(transaction: unknown): number | null {
  return isRecord(transaction) ? (parseChainId(transaction.chainId) ?? null) : null;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const CALLDATA_RE = /^0x([0-9a-fA-F]{2})*$/;
/** The two MetaTransaction structs a Decentraland contract hashes, by the field that carries the call. */
const META_TRANSACTION_SCHEMAS = ["functionSignature", "functionData"].map((calldataField) => ({
  calldataField,
  fields: [
    { name: "nonce", type: "uint256" },
    { name: "from", type: "address" },
    { name: calldataField, type: "bytes" },
  ],
}));

/** The domain struct every Decentraland contract hashes (decentraland-transactions' DOMAIN_TYPE). */
const DECENTRALAND_DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
] as const;

/** The fields EIP-712 defines for a domain, with their standard types. */
const EIP712_DOMAIN_FIELD_TYPES: ReadonlyMap<string, string> = new Map([
  ["name", "string"],
  ["version", "string"],
  ["chainId", "uint256"],
  ["verifyingContract", "address"],
  ["salt", "bytes32"],
]);

/**
 * The call a well-formed MetaTransaction carries: its calldata, sender, contract and chain; null when it isn't shaped as
 * a Decentraland contract signs one. As upstream checks it: the struct, a message of exactly its fields, a domain of
 * standard fields declared exactly, and the payload hashing as viem would sign it, the same as one rebuilt from the
 * resolved fields alone.
 */
function readMetaTransaction(typedData: Record<string, unknown>) {
  const { types, domain, message } = typedData;
  if (!isRecord(types) || !isRecord(domain) || !isRecord(message)) return null;
  const declared = types.MetaTransaction;
  const schema = META_TRANSACTION_SCHEMAS.find(
    ({ fields }) =>
      Array.isArray(declared) &&
      declared.length === fields.length &&
      fields.every((field, i) => isRecord(declared[i]) && declared[i].name === field.name && declared[i].type === field.type),
  );
  if (!schema) return null;
  const keys = Object.keys(message);
  if (keys.length !== schema.fields.length || schema.fields.some(({ name }) => !keys.includes(name))) return null;
  const calldata = message[schema.calldataField];
  const { from } = message;
  const { verifyingContract } = domain;
  if (typeof calldata !== "string" || calldata.length < 10 || !CALLDATA_RE.test(calldata)) return null;
  if (typeof from !== "string" || !ADDRESS_RE.test(from)) return null;
  if (typeof verifyingContract !== "string" || !ADDRESS_RE.test(verifyingContract)) return null;
  const fromSalt = parseChainId(domain.salt);
  const fromChainId = parseChainId(domain.chainId);
  if (fromSalt !== undefined && fromChainId !== undefined && fromSalt !== fromChainId) return null;
  const chainId = fromSalt ?? fromChainId;
  if (chainId === undefined) return null;
  const domainKeys = Object.keys(domain);
  if (domainKeys.some((key) => !EIP712_DOMAIN_FIELD_TYPES.has(key))) return null;
  const domainType = types.EIP712Domain;
  const declaresDomainExactly =
    Array.isArray(domainType) &&
    domainType.length === domainKeys.length &&
    new Set(domainType.map((field) => (isRecord(field) ? field.name : undefined))).size === domainKeys.length &&
    domainType.every(
      (field) =>
        isRecord(field) &&
        typeof field.name === "string" &&
        domainKeys.includes(field.name) &&
        field.type === EIP712_DOMAIN_FIELD_TYPES.get(field.name),
    );
  if (!declaresDomainExactly) return null;
  const canonical = {
    domain,
    primaryType: "MetaTransaction",
    types: { EIP712Domain: domainType, MetaTransaction: schema.fields },
    message: { nonce: message.nonce, from, [schema.calldataField]: calldata },
  };
  try {
    if (hashTypedData(typedData as never) !== hashTypedData(canonical as never)) return null;
  } catch {
    // A value viem can't hash (an object nonce, say): no wallet would sign it either.
    return null;
  }
  return { calldataField: schema.calldataField, calldata, from, verifyingContract, chainId };
}

/**
 * Whether the typed data is the MetaTransaction `contract` hashes and nothing more: its struct, and exactly its domain
 * (name, version, address and the chain's salt), with no other member or declared type.
 */
function signsAsTheContractHashes(
  typedData: Record<string, unknown>,
  contract: KnownContract,
  meta: { calldataField: string; verifyingContract: string; chainId: number },
): boolean {
  const expected = contract.domain;
  if (!expected || meta.calldataField !== expected.calldataField) return false;
  const exactly = (value: unknown, keys: string[]) =>
    isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => key in value);
  if (!exactly(typedData, ["types", "domain", "primaryType", "message"])) return false;
  if (!exactly(typedData.types, ["EIP712Domain", "MetaTransaction"])) return false;
  // The domain struct decentraland-transactions declares, field for field and in its order: the contract hashes no other.
  const declared = (typedData.types as Record<string, unknown>).EIP712Domain;
  if (
    !Array.isArray(declared) ||
    declared.length !== DECENTRALAND_DOMAIN_TYPE.length ||
    !DECENTRALAND_DOMAIN_TYPE.every(
      (expected, i) => isRecord(declared[i]) && declared[i].name === expected.name && declared[i].type === expected.type,
    )
  ) {
    return false;
  }
  const { domain } = typedData;
  if (!exactly(domain, ["name", "version", "verifyingContract", "salt"]) || !isRecord(domain)) return false;
  const salt = `0x${meta.chainId.toString(16).padStart(64, "0")}`;
  return (
    domain.name === expected.name &&
    domain.version === expected.version &&
    typeof domain.salt === "string" &&
    domain.salt.toLowerCase() === salt
  );
}

async function describeTransaction(
  params: unknown[],
  route: TransactionRoute | null,
  context: DescribeContext,
): Promise<RequestSummary | null> {
  if (route?.kind === "relayed") {
    return {
      kind: "dcl_transaction",
      contractName: RELAYED_CONTRACT_NAMES[route.contract.kind],
      functionName: route.call.functionName,
      relayed: true,
      branded: RELAYED_BRANDING[route.contract.kind],
    };
  }
  const [{ to, data, value }] = buildTransactionParams(params);
  // The chain the request names, for the contract it calls; the wallet itself sends on its own (walletChainId).
  const chainId = requestedChain(params[0]) ?? context.relayChainId;
  if (data === "0x") {
    // Empty calldata still runs a contract's receive function: only an address confirmed without code, on the chain the
    // wallet sends on, is a plain transfer. Upstream checked its connected wallet's chain; one the page doesn't know
    // leaves the recipient unverified.
    const walletChain = context.walletChainId;
    const withoutCode = walletChain != null && (await context.isWithoutCode(to, walletChain).catch(() => false));
    return withoutCode ? { kind: "native_transfer" } : { kind: "unknown_transaction", reason: "unverified_recipient" };
  }
  // Another Decentraland contract than the two the page relays to: the page hands its call to the wallet, as it is.
  const known =
    (chainId !== context.relayChainId ? registryContract(to, chainId) : null) ?? registryContract(to, context.relayChainId);
  if (!known) return { kind: "unknown_transaction", reason: "unknown_contract" };
  // A Decentraland contract takes only a call its ABI decodes, with no value: anything else is broken or hostile, and
  // upstream refuses it unclassified rather than count it as recognized.
  const call = decodeKnownCall(known, data);
  if (!call || BigInt(value) !== 0n) return null;
  return {
    kind: "dcl_transaction",
    contractName: known.name,
    functionName: call.functionName,
    relayed: false,
    branded: null,
  };
}

async function describeTypedData(params: unknown[], method: string, context: DescribeContext): Promise<RequestSummary | null> {
  const param = params[1];
  let parsed: unknown = param;
  if (typeof param === "string") {
    try {
      parsed = JSON.parse(param);
    } catch {
      parsed = null;
    }
  }
  if (!isRecord(parsed) || parsed.primaryType !== "MetaTransaction") return { kind: "unknown_typed_data" };

  // A CreditsManager's MetaTransaction, read as the page reads it: a purchase recognized from the bytes, or why not.
  let credits: ReturnType<typeof readCreditsMetaTransaction>;
  try {
    credits = readCreditsMetaTransaction(parsed, context.signer.toLowerCase(), context.relayChainId, method);
  } catch (err) {
    // Aimed at the CreditsManager but not as it hashes a MetaTransaction: refused, as upstream refuses it unclassified.
    if (err instanceof RefusedDecentralandCall) return null;
    throw err;
  }
  if (credits) {
    const manager = creditsManager(context.relayChainId);
    const recognition = recognizeCreditsPurchase(manager?.address ?? "", credits, {
      signer: context.signer.toLowerCase(),
      chainId: context.relayChainId,
      nowSeconds: context.nowSeconds ?? Date.now() / 1000,
    });
    return {
      kind: "dcl_meta_transaction",
      contractName: ContractName.CreditsManager,
      functionName: credits.functionName,
      credits: recognition.status === "recognized" ? "recognized" : recognition.reason,
    };
  }

  const domain = isRecord(parsed.domain) ? parsed.domain : {};
  const claimed = typeof domain.verifyingContract === "string" && ADDRESS_RE.test(domain.verifyingContract) ? domain.verifyingContract : null;
  const claimedChain = parseChainId(domain.salt) ?? parseChainId(domain.chainId) ?? null;
  let known: KnownContract | null = null;
  if (claimed) {
    const chains =
      claimedChain === null
        ? [...SUPPORTED_CHAINS.filter((id) => id !== context.relayChainId), context.relayChainId]
        : claimedChain !== context.relayChainId
          ? [claimedChain, context.relayChainId]
          : [context.relayChainId];
    for (const chainId of chains) {
      known = await knownContract(claimed, chainId, context);
      if (known) break;
    }
  }
  const meta = readMetaTransaction(parsed);
  // Not shaped as a Decentraland MetaTransaction: upstream refuses one for a known contract, and shows any other raw.
  if (!meta) return known ? null : { kind: "unknown_typed_data" };
  const unknown = (reason: string): RequestSummary | null => (known ? null : { kind: "unknown_meta_transaction", reason });
  if (meta.chainId !== context.relayChainId) return unknown("other_chain");
  if (meta.from.toLowerCase() !== context.signer.toLowerCase()) return unknown("from_mismatch");
  if (!known) return { kind: "unknown_meta_transaction", reason: "unknown_contract" };
  // A MetaTransaction for a known contract that isn't exactly what it hashes, or whose call doesn't read, upstream
  // refuses unclassified.
  if (!signsAsTheContractHashes(parsed, known, meta)) return null;
  const call = decodeKnownCall(known, meta.calldata);
  if (!call || call.forwardsCall) return null;
  return {
    kind: "dcl_meta_transaction",
    contractName: known.name,
    functionName: call.functionName,
    credits: "unrelated",
  };
}

/**
 * Upstream's `Request classified` facts for a request the page loaded; null where upstream would have refused it
 * unclassified, or a lookup it needs couldn't answer.
 */
export async function describeRequest(
  request: { method: string; params: unknown[]; route: TransactionRoute | null },
  context: DescribeContext,
): Promise<RequestSummary | null> {
  const { method, params, route } = request;
  try {
    if (method === "eth_sendTransaction") return await describeTransaction(params, route, context);
    if (method === "eth_signTypedData_v3" || method === "eth_signTypedData_v4") return await describeTypedData(params, method, context);
    if (method === "personal_sign") return { kind: "personal_sign" };
    return { kind: method };
  } catch {
    return null;
  }
}
