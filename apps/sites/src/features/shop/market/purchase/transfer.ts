// from: shop@2d3bf62:app/src/lib/buy.ts (transferItem, transferViaMetaTransaction);
//       marketplace@3bf3662f:webapp/src/modules/nft/sagas.ts (TRANSFER_NFT)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import type { ReviewToken } from "@shop/model/review";
import { encodeFunctionData } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { parseEvmAddress, sameAddress } from "@shop/model/address";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { collectionV2, ERC721_ABI } from "@shop/market/lib/contracts";
import { sendMetaTransaction } from "../lib/metaTx";
import { sendCall, waitForReceipt, walletAccount, type WaitOptions } from "../lib/tx";
import { OutcomeUnknownError, relayRefused, watchSends } from "./outcome";

const ZERO = "0x0000000000000000000000000000000000000000";

export type TransferProblem = "invalidAddress" | "sameAddress" | "zeroAddress";

export function transferProblem(to: string, from: string | null): TransferProblem | null {
  const address = parseEvmAddress(to.trim());
  if (!address) return "invalidAddress";
  if ((address as string) === ZERO) return "zeroAddress";
  if (from && sameAddress(address, from)) return "sameAddress";
  return null;
}

/**
 * Sends a token. A Polygon collection's goes through the relay, with no fee; if the relay refuses it, the wallet is asked to
 * send it and pay the fee, unless `relayOnly`. Resolves once the network confirmed it. `OutcomeUnknownError`: it may have
 * gone out, and nothing says whether it did.
 */
export async function transferItem(opts: {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  contractAddress: string;
  chainId: ChainId;
  tokenId: string;
  to: string;
  collection?: boolean;
  gasless?: boolean;
  /** A signer that sends nothing itself: the relay's refusal is the answer. */
  relayOnly?: boolean;
  onSubmitted?: (hash: string) => void;
  wait?: WaitOptions;
}): Promise<string> {
  const from = await walletAccount(opts.provider);
  const problem = transferProblem(opts.to, from);
  if (problem) throw new Error(problem === "sameAddress" ? "You already own this." : "Enter a valid address to send it to.");
  const to = opts.to.trim().toLowerCase() as `0x${string}`;
  const args = [from as `0x${string}`, to, BigInt(opts.tokenId)] as const;
  const confirmed = (hash: string) => {
    opts.onSubmitted?.(hash);
    return waitForReceipt(opts.chainId, hash, "The transfer", opts.wait);
  };

  if (isPolygon(opts.chainId) && (opts.collection ?? true) && opts.gasless !== false) {
    let posted = false;
    let relayed: string | null = null;
    try {
      relayed = await sendMetaTransaction({
        provider: opts.provider,
        review: opts.review,
        contract: collectionV2(opts.chainId, opts.contractAddress),
        kind: "collection",
        functionData: encodeFunctionData({ abi: ERC721_ABI, functionName: "transferFrom", args }),
        fetchImpl: (...request) => {
          posted = true;
          return fetch(...request);
        },
      });
    } catch (e) {
      if (posted && !relayRefused(e)) throw new OutcomeUnknownError();
      if (!posted || opts.relayOnly) throw e;
    }
    if (relayed) return confirmed(relayed);
  }

  const watched = watchSends(opts.provider);
  let hash: string;
  try {
    hash = await sendCall(watched.provider, { review: opts.review, chainId: opts.chainId, to: opts.contractAddress, abi: ERC721_ABI, functionName: "transferFrom", args });
  } catch (e) {
    throw watched.outcome(e);
  }
  return confirmed(hash);
}
