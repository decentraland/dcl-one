// What a page asks a wallet to sign or send, read from the request itself: in words for the report, and decoded, so a
// scenario can check that the wallet would sign what the screen says.
import { decodeFunctionData, formatEther, parseAbi, type Hex } from "viem";
import { polygonAmoy } from "viem/chains";
import { AMOY_COLLECTION_MANAGER, AMOY_CREDITS_MANAGER, AMOY_MANA, AMOY_TRADE_CONTRACTS } from "./contracts.mts";

/** One side of a trade. `kind`: the marketplace's asset types; a MANA amount can also be named in dollars, and `other` is an
 * amount of anything else. `to`: who gets it, where the request says so. */
export type Asset = { kind: "MANA" | "dollars" | "token" | "item" | "other"; contract: string; value: bigint; to?: string };
/** The wallet that is asked, and the chain that the request is for. */
export type By = { from: string; chain: number };
export type Asked = {
  /** Completes "the wallet is asked …". */
  what: string;
  /** Not of a message, which is for no chain. */
  by?: By;
  /** The contract the signature is for, or the transaction goes to. */
  contract?: string;
  /** The call it makes there, by the wallet or by the relay for it. */
  call?: { name: string; args: readonly unknown[] };
  /** A signed listing or offer, which stays open until someone takes it, it expires or it is cancelled. */
  trade?: { gives: Asset[]; gets: Asset[]; expires: number };
};
export type TypedData = { domain: { name?: unknown; verifyingContract?: unknown; chainId?: unknown; salt?: unknown }; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };

export const CALLS = parseAbi([
  "struct ExternalCheck { address contractAddress; bytes4 selector; bytes value; bool required; }",
  "struct Checks { uint256 uses; uint256 expiration; uint256 effective; bytes32 salt; uint256 contractSignatureIndex; uint256 signerSignatureIndex; bytes32 allowedRoot; bytes32[] allowedProof; ExternalCheck[] externalChecks; }",
  "struct Asset { uint256 assetType; address contractAddress; uint256 value; address beneficiary; bytes extra; }",
  "struct Trade { address signer; bytes signature; Checks checks; Asset[] sent; Asset[] received; }",
  "struct ItemToBuy { address collection; uint256[] ids; uint256[] prices; address[] beneficiaries; }",
  "struct Credit { uint256 value; uint256 expiresAt; bytes32 salt; }",
  "struct ExternalCall { address target; bytes4 selector; bytes data; uint256 expiresAt; bytes32 salt; }",
  "struct UseCreditsArgs { Credit[] credits; bytes[] creditsSignatures; ExternalCall externalCall; bytes customExternalCallSignature; uint256 maxUncreditedValue; uint256 maxCreditedValue; }",
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function accept(Trade[] trades)",
  "function cancelSignature(Trade[] trades)",
  "function buy(ItemToBuy[] items)",
  "function useCredits(UseCreditsArgs args)",
  "function createCollection(address _forwarder, address _factory, bytes32 _salt, string _name, string _symbol, string _baseURI, address _creator, (string rarity, uint256 price, address beneficiary, string metadata)[] _items)",
  "function setMinters(address[] _minters, bool[] _values)",
]);

const NAMES: Record<string, string> = Object.fromEntries(
  [[AMOY_MANA, "MANA"], ...AMOY_TRADE_CONTRACTS.slice(1).map((c, n) => [c, ["Marketplace V3", "Marketplace V2", "Marketplace V1", "the older marketplace", "the older bids contract", "the Collection Store"][n]!]), [AMOY_CREDITS_MANAGER, "the Credits manager"], [AMOY_COLLECTION_MANAGER, "the Collection Manager"]].map(([address, name]) => [address!.toLowerCase(), name!]),
);
/** A contract as a person knows it, or its address. */
export const contractName = (address: unknown): string => NAMES[String(address).toLowerCase()] ?? String(address);

const KINDS: Record<string, Asset["kind"]> = { "1": "MANA", "2": "dollars", "3": "token", "4": "item" };
/** What the assets of a request are: an amount is MANA only in the MANA contract. */
export const assets = (list: unknown): Asset[] =>
  (list as { assetType: unknown; contractAddress: unknown; value: unknown; beneficiary?: unknown }[]).map((a) => {
    const [kind, contract] = [KINDS[String(a.assetType)] ?? "other", String(a.contractAddress).toLowerCase()];
    return { kind: (kind === "MANA" || kind === "dollars") && contract !== AMOY_MANA ? "other" : kind, contract, value: BigInt(a.value as string), ...(a.beneficiary === undefined ? {} : { to: String(a.beneficiary).toLowerCase() }) };
  });
const number = (tokenId: bigint) => `#${tokenId & ((1n << 216n) - 1n)}`;
const told = (list: Asset[]) => list.map((a) => (a.kind === "MANA" ? `${formatEther(a.value)} MANA` : a.kind === "dollars" ? `$${formatEther(a.value)} in MANA` : a.kind === "token" ? `token ${number(a.value)}` : a.kind === "item" ? `item ${a.value}` : `${formatEther(a.value)} of ${a.contract}`)).join(" and ");

function callIn(data: unknown): Asked["call"] {
  try {
    const { functionName: name, args } = decodeFunctionData({ abi: CALLS, data: data as Hex });
    return { name, args: args as readonly unknown[] };
  } catch {
    return undefined;
  }
}

const counted = (n: number, one: string) => (n === 1 ? `a ${one}` : `${n} ${one}s`);
/** What a call does, as a person would say it. */
function callWords(contract: unknown, call: Asked["call"]): string {
  const [first, second, third] = call?.args ?? [];
  switch (call?.name) {
    case "approve":
      return second === 0n ? `to stop letting ${contractName(first)} spend its MANA` : `to let ${contractName(first)} spend its MANA`;
    case "setApprovalForAll":
      return second ? `to let ${contractName(first)} sell its items of a collection` : `to stop letting ${contractName(first)} sell its items of a collection`;
    case "transferFrom":
    case "safeTransferFrom":
      return `to transfer token ${number(third as bigint)}`;
    case "accept":
      return `to accept ${counted((first as unknown[]).length, "signed trade")}: ${(first as { sent: unknown; received: unknown }[]).map((t) => `${told(assets(t.received))} for ${told(assets(t.sent))}`).join("; ")}`;
    case "cancelSignature":
      return `to cancel ${counted((first as unknown[]).length, "signed trade")}`;
    case "buy": {
      const items = first as { ids: readonly bigint[]; prices: readonly bigint[] }[];
      return `to buy ${counted(items.reduce((sum, i) => sum + i.ids.length, 0), "new item")} for ${formatEther(items.flatMap((i) => i.prices).reduce((sum, p) => sum + p, 0n))} MANA`;
    }
    case "useCredits":
      return "to pay with Credits";
    case "createCollection":
      return `to publish the collection “${call.args[3]}”, of ${counted((call.args[7] as unknown[]).length, "new item")}`;
    case "setMinters":
      return (second as boolean[]).every(Boolean) ? `to let ${(first as string[]).map(contractName).join(" and ")} sell new items of a collection` : "to change who may sell new items of a collection";
    default:
      return `to call ${contractName(contract)}`;
  }
}

/** A typed-data signature: a listing or an offer, or a call the relay makes and pays for. */
export function askedToSign({ domain, primaryType, message }: TypedData, by: By): Asked {
  const contract = domain.verifyingContract === undefined ? undefined : String(domain.verifyingContract).toLowerCase();
  const at = { by, ...(contract ? { contract } : {}) };
  if (primaryType === "Trade" && message.sent && message.received) {
    const trade = { gives: assets(message.sent), gets: assets(message.received), expires: Number((message.checks as { expiration?: unknown } | undefined)?.expiration ?? 0) };
    const offer = trade.gives[0]?.kind === "MANA";
    return { what: offer ? `to sign an offer of ${told(trade.gives)} for ${told(trade.gets)}` : `to sign a listing of ${told(trade.gives)} for ${told(trade.gets)}`, ...at, trade };
  }
  if (primaryType === "MetaTransaction") {
    const call = callIn(message.functionSignature ?? message.functionData);
    return { what: `${callWords(contract, call)}, with a signature`, ...at, ...(call ? { call } : {}) };
  }
  return { what: `to sign a ${primaryType} for ${domain.name ?? "an unnamed contract"}`, ...at };
}

/** A transaction, whose gas the wallet pays. */
export function askedToSend(tx: { to?: string; data?: string; input?: string }, by: By): Asked {
  const contract = tx.to?.toLowerCase();
  const call = callIn(tx.data ?? tx.input);
  return { what: `${callWords(contract, call)}, and to pay the gas`, by, ...(contract ? { contract } : {}), ...(call ? { call } : {}) };
}

/** Throws at a request for a chain where the Shop settles nothing here. The other testnet has contracts of the same names. */
export function onAmoy({ what, by }: Asked): void {
  if (by && by.chain !== polygonAmoy.id) throw new Error(`the wallet was asked ${what}, on chain ${by.chain}, and the Shop settles on Amoy`);
}
