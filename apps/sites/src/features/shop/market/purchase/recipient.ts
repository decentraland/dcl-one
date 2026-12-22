// What is at the address a token is about to go to, read from the token's chain before anything is signed.

import { encodeFunctionData } from "viem";

import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isRevert } from "../ethereum/chain";
import { rpc } from "../lib/rpc";
import { bounded } from "../lib/tx";

/** How long the read may take: what depends on it goes on without it after that. */
const READ_TIMEOUT_MS = 8_000;

/**
 * `contract`: a contract lives there. Not an account that only borrows some code (EIP-7702): it still has its own key.
 * `refuses`: what is there can't receive this token. The safe transfer reverts and the plain one wouldn't, so it isn't the
 * token, nor who has it. Each is null when the chain didn't answer what it needs; one doesn't wait for the other.
 */
export type Recipient = { contract: boolean | null; refuses: boolean | null };

export type TransferTerms = { chainId: ChainId; contractAddress: string; tokenId: string; from: string; to: string };

/**
 * Reads the recipient of a transfer: its code and the two calls at once, each within the same deadline. A read that didn't
 * answer leaves its part null and the rest as read.
 */
export async function readRecipient({ chainId, contractAddress, tokenId, from, to }: TransferTerms): Promise<Recipient> {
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
  const [code, safe, plain] = await Promise.all([answer(rpc<unknown>(chainId, "eth_getCode", [to, "latest"])), answer(goes("safeTransferFrom")), answer(goes("transferFrom"))]);
  const read = typeof code === "string" && /^0x[0-9a-fA-F]*$/.test(code) ? code.toLowerCase() : null;
  // Only the safe call refused where the plain one goes says it is the recipient.
  const refuses = safe === true ? false : safe === false && plain !== null ? plain : null;
  return { contract: read === null ? null : read !== "0x" && !read.startsWith("0xef0100"), refuses };
}
