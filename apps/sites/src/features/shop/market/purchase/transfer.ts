// from: shop@2d3bf62:app/src/lib/buy.ts (transferItem, transferViaMetaTransaction);
//       marketplace@3bf3662f:webapp/src/modules/nft/sagas.ts (TRANSFER_NFT)
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.

import { relayWaitText } from "@shop/checkout/lib/errors";
import type { ReviewToken } from "@shop/model/review";
import { encodeFunctionData, isAddress } from "viem";

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { isBurnAddress, parseEvmAddress, sameAddress } from "@shop/model/address";
import { isPolygon, type ChainId } from "@shop/model/chain";
import { collectionV2, ERC721_ABI } from "@shop/market/lib/contracts";
import { sendMetaTransaction } from "../lib/metaTx";
import { sendCall, waitForReceipt, walletAccount, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { OutcomeUnknownError, relayRefused, watchSends } from "./outcome";
import { readRecipient } from "./recipient";

/** `mistyped`: its capitals say that one of its characters isn't the one it was written with. */
/** `lost`: nobody holds a key for it (`isBurnAddress`), so what is sent there stays there. */
export type TransferProblem = "invalidAddress" | "sameAddress" | "lost" | "mistyped";

/** What is at the address can't receive this token. Nothing was signed or sent. */
export class RecipientRefusesError extends Error {
  override name = "RecipientRefusesError";
  constructor() {
    super("That address can't receive this item.");
  }
}

/** Capitals and small letters together carry a checksum (EIP-55); an address all in one case carries none. */
export function mistyped(address: string): boolean {
  const digits = address.slice(2);
  return digits !== digits.toLowerCase() && digits !== digits.toUpperCase() && !isAddress(address, { strict: true });
}

export function transferProblem(to: string, from: string | null): TransferProblem | null {
  const address = parseEvmAddress(to.trim());
  if (!address) return "invalidAddress";
  if (from && sameAddress(address, from)) return "sameAddress";
  if (isBurnAddress(address)) return "lost";
  return mistyped(to.trim()) ? "mistyped" : null;
}

/**
 * Sends a token with its contract's own `safeTransferFrom`, which a contract that can't receive it turns down, so the token
 * stays. One is told before anything is signed (`RecipientRefusesError`). A Polygon collection's goes through the relay, with no fee; if the relay refuses it, the wallet is asked to
 * send it and pay the fee, unless `relayOnly`. Resolves once the network confirmed it. `OutcomeUnknownError`: it may have
 * gone out, and nothing says whether it did.
 */
export async function transferItem(opts: {
  provider: Eip1193Provider;
  /** The confirmation this is for (`@shop/model/review`): read right before each wallet or relay action. */
  review: ReviewToken;
  /** The account the transfer was reviewed for. The wallet has to answer it from its first read, or nobody is asked to sign. */
  account: string;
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
  if (from !== opts.account.toLowerCase()) throw new WalletAccountChangedError();
  const problem = transferProblem(opts.to, from);
  if (problem) throw new Error(problem === "sameAddress" ? "You already own this." : "Enter a valid address to send it to.");
  const to = opts.to.trim().toLowerCase() as `0x${string}`;
  const args = [from as `0x${string}`, to, BigInt(opts.tokenId)] as const;
  // Without an answer it goes on: the token's contract asks the recipient again.
  const recipient = await readRecipient({ chainId: opts.chainId, contractAddress: opts.contractAddress, tokenId: opts.tokenId, from, to }, { otherChain: false });
  if (recipient.refuses === true) throw new RecipientRefusesError();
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
        // The wallet may have switched while the recipient was read: the call names this account, and no other signs it.
        account: from,
        functionData: encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args }),
        fetchImpl: (...request) => {
          posted = true;
          return fetch(...request);
        },
      });
    } catch (e) {
      if (posted && !relayRefused(e)) throw new OutcomeUnknownError(relayWaitText(e));
      if (!posted || opts.relayOnly || relayWaitText(e)) throw e;
    }
    if (relayed) return confirmed(relayed);
  }

  const watched = watchSends(opts.provider);
  let hash: string;
  try {
    hash = await sendCall(watched.provider, { review: opts.review, chainId: opts.chainId, to: opts.contractAddress, abi: ERC721_ABI, functionName: "safeTransferFrom", args, account: from });
  } catch (e) {
    throw watched.outcome(e);
  }
  return confirmed(hash);
}
