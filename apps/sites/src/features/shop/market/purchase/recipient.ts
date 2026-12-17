// What is at the address a token is about to go to, read from the token's chain before anything is signed.

import { encodeFunctionData } from "viem";

import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { isRevert } from "../ethereum/chain";
import { rpc, RpcError } from "../lib/rpc";
import { bounded } from "../lib/tx";

/** How long the read may take: what depends on it goes on without it after that. */
const READ_TIMEOUT_MS = 8_000;

/**
 * `contract`: a contract lives there. Not an account that only borrows some code (EIP-7702): it still has its own key.
 * `refuses`: what is there can't receive this token. The safe transfer reverts and the plain one wouldn't, so it isn't the
 * token, nor who has it.
 */
export type Recipient = { contract: boolean; refuses: boolean };

export type TransferTerms = { chainId: ChainId; contractAddress: string; tokenId: string; from: string; to: string };

/** Reads the recipient of a transfer. Throws when the chain didn't answer, which says nothing of the recipient. */
export function readRecipient(terms: TransferTerms): Promise<Recipient> {
  return bounded(read(terms), READ_TIMEOUT_MS);
}

async function read({ chainId, contractAddress, tokenId, from, to }: TransferTerms): Promise<Recipient> {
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
  const [code, safe] = await Promise.all([rpc(chainId, "eth_getCode", [to, "latest"]), goes("safeTransferFrom")]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code)) throw new RpcError("RPC eth_getCode answered no code", null);
  return { contract: code !== "0x" && !code.toLowerCase().startsWith("0xef0100"), refuses: !safe && (await goes("transferFrom")) };
}
