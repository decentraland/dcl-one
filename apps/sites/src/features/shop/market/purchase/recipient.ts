// What is at the address a token is about to go to, read before anything is signed: from the token's chain, and from the
// other one when there is nothing here. A contract that is only on the other chain has nobody to move what is sent here.

import { encodeFunctionData } from "viem";

import { isContractCode } from "@shop/model/address";
import { CHAIN, type ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isRevert } from "../ethereum/chain";
import { rpc } from "../lib/rpc";
import { bounded } from "../lib/tx";

/** How long the read may take: what depends on it goes on without it after that. */
const READ_TIMEOUT_MS = 8_000;

/**
 * `contract`: a contract lives there. Not an account that only borrows some code (EIP-7702): it still has its own key.
 * `refuses`: what is there can't receive this token. The safe transfer reverts and the plain one wouldn't, so it isn't the
 * token, nor who has it. `onOtherChain`: nothing is here, and a contract is on the other chain (`otherChain`), as a Safe deployed
 * on one chain only; null when nothing is here and the other chain didn't answer, false when this one didn't. `contract` and
 * `refuses` are null when the chain didn't answer what each needs; one doesn't wait for the other.
 */
export type Recipient = { contract: boolean | null; refuses: boolean | null; onOtherChain: boolean | null };

/** Ethereum's and Polygon's other chain, on mainnet and on the test networks. */
export function otherChain(chainId: ChainId): ChainId {
  const pairs: Record<number, ChainId> = { [CHAIN.ETHEREUM]: CHAIN.POLYGON, [CHAIN.POLYGON]: CHAIN.ETHEREUM, [CHAIN.SEPOLIA]: CHAIN.AMOY, [CHAIN.AMOY]: CHAIN.SEPOLIA };
  return pairs[chainId] ?? chainId;
}

/** How long the other chain may take to answer. */
const OTHER_CHAIN_TIMEOUT_MS = 5_000;

/** Whether a contract is at `address` on the chain other than `chainId`: null when that chain doesn't answer. */
export async function isContractOnOtherChain(chainId: ChainId, address: string): Promise<boolean | null> {
  const other = otherChain(chainId);
  if (other === chainId) return false;
  const code = await bounded(rpc<unknown>(other, "eth_getCode", [address, "latest"]), OTHER_CHAIN_TIMEOUT_MS).catch(() => null);
  return typeof code === "string" && /^0x([0-9a-fA-F]{2})*$/.test(code) ? isContractCode(code) : null;
}

export type TransferTerms = { chainId: ChainId; contractAddress: string; tokenId: string; from: string; to: string };

/**
 * Reads the recipient of a transfer: its code and the two calls at once, each within the same deadline, and the other chain's
 * code unless `otherChain` is false. A read that didn't answer leaves its part null and the rest as read.
 */
export async function readRecipient({ chainId, contractAddress, tokenId, from, to }: TransferTerms, opts: { otherChain?: boolean } = {}): Promise<Recipient> {
  const answer = <T>(read: Promise<T>) => bounded(read, READ_TIMEOUT_MS).catch(() => null);
  const goes = async (functionName: "safeTransferFrom" | "transferFrom") => {
    const data = encodeFunctionData({ abi: ERC721_ABI, functionName, args: [from as `0x${string}`, to as `0x${string}`, BigInt(tokenId)] });
    try {
      await rpc(chainId, "eth_call", [{ from, to: contractAddress, data }, "latest"]);
      return true;
    } catch (e) {
      if (isRevert(e)) return false;
      throw e;
    }
  };
  const [code, safe, plain, elsewhere] = await Promise.all([
    answer(rpc<unknown>(chainId, "eth_getCode", [to, "latest"])),
    answer(goes("safeTransferFrom")),
    answer(goes("transferFrom")),
    opts.otherChain === false ? false : isContractOnOtherChain(chainId, to),
  ]);
  const read = typeof code === "string" && /^0x[0-9a-fA-F]*$/.test(code) ? code.toLowerCase() : null;
  // Only the safe call refused where the plain one goes says it is the recipient.
  const refuses = safe === true ? false : safe === false && plain !== null ? plain : null;
  return { contract: read === null ? null : isContractCode(read), refuses, onOtherChain: read === "0x" ? elsewhere : false };
}
