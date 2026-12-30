// The signed calls that were handed to the relay and may still run. A meta-transaction runs at most once, at the nonce it
// was signed with, whatever the relay answered: until the target's nonce for its account is past that one, sending the same
// effect another way could do it twice, or have an earlier one undo it later.
import { decodeFunctionData, parseAbi } from "viem";

import type { RefusedCall } from "../lib/relay-refusal";

/** Calls whose effect is on one thing whatever else they say: two of them on it are never both let out. */
const SUBJECTS = parseAbi([
  "function approve(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function cancelOrder(address nft, uint256 assetId)",
  "function executeOrder(address nft, uint256 assetId, uint256 price)",
  "function safeExecuteOrder(address nft, uint256 assetId, uint256 price, bytes fingerprint)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function setMinters(address[] minters, bool[] values)",
  "function issueTokens(address[] beneficiaries, uint256[] itemIds)",
]);

/** What `data` acts on. A call of any other kind is one of its own, byte for byte. */
export function callSubject(data: `0x${string}`): string {
  try {
    const { functionName, args } = decodeFunctionData({ abi: SUBJECTS, data });
    switch (functionName) {
      case "approve":
      case "setApprovalForAll":
        return `${functionName}:${args[0]}`.toLowerCase();
      case "cancelOrder":
        return `cancelOrder:${args[0]}:${args[1]}`.toLowerCase();
      case "executeOrder":
      case "safeExecuteOrder":
        return `executeOrder:${args[0]}:${args[1]}`.toLowerCase();
      case "transferFrom":
      case "safeTransferFrom":
        return `transfer:${args[2]}`;
      default:
        return functionName;
    }
  } catch {
    return data.toLowerCase();
  }
}

const PREFIX = "dcl-shop-relayed:v1:";
const keyOf = (call: RefusedCall) => `${PREFIX}${call.chainId}:${call.to.toLowerCase()}:${call.from.toLowerCase()}:${callSubject(call.data)}`;

// The other tabs and a reload read it too. What the storage doesn't take, this page still knows.
const here = new Map<string, string>();
export function resetRelayedCallsForTests() {
  here.clear();
  if (typeof localStorage !== "undefined") for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key);
}
function read(key: string): string | null {
  const own = here.get(key);
  if (own !== undefined) return own;
  try {
    return localStorage.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  here.delete(key);
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Full, or there is none.
  }
  if (value !== null && read(key) !== value) here.set(key, value);
}
const nonceOf = (kept: string): bigint | null => (/^\d+(?=:)/.test(kept) ? BigInt(kept.slice(0, kept.indexOf(":"))) : null);
let last = 0;

/**
 * Keeps `call`, signed at `nonce`, from right before it is handed to the relay. The answer it gives back lets it go: only for
 * the relay's word that it sent nothing. An earlier one it took the place of is kept again then.
 */
export function holdRelayed(call: RefusedCall, nonce: bigint): () => void {
  const key = keyOf(call);
  const prior = read(key);
  const priorNonce = prior === null ? null : nonceOf(prior);
  // One at a higher nonce can still run once this one can't.
  const mine = `${priorNonce !== null && priorNonce > nonce ? priorNonce : nonce}:${Date.now()}-${++last}-${Math.random()}`;
  write(key, mine);
  return () => {
    if (read(key) === mine) write(key, prior);
  };
}

/** Whether an earlier call on the same thing as `call` may still run. One whose nonce can't be read may. */
export async function relayedMayRun(call: RefusedCall, readNonce: () => Promise<bigint>): Promise<boolean> {
  const key = keyOf(call);
  const kept = read(key);
  if (kept === null) return false;
  const nonce = nonceOf(kept);
  const current = nonce === null ? null : await readNonce().catch(() => null);
  if (nonce === null || current === null || current <= nonce) return true;
  if (read(key) === kept) write(key, null);
  return false;
}
