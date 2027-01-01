// An offer on a token on Ethereum, as an email account's in-app wallet may sign it. The other thing that wallet signs there
// is a listing of its own token (`ethereumListing.ts`).
// A signed bid lets its marketplace take the MANA it names, out of the account's allowance, for as long as it is open, so it
// is held to more than `signingIntent.ts` asks of any bid: this build's own Ethereum chain, the newest marketplace (the node
// takes bids on no other), one token and never any copy of an item, and an Estate only with the fingerprint of what it
// holds, which the marketplace checks when the offer is accepted.

import { landNetwork } from "../../land/contracts";
import { latestOffChainMarketplace } from "./contracts";
import { isRecord, lower, mismatch, WORD } from "./intentParts";
import { isEthereumChain, isTokenContract, OFFERS_CEILING } from "./sendIntent";
import { checkSigningIntent, type BidIntent, type SigningIntent } from "./signingIntent";

/** Throws `IntentMismatchError` unless `typedData` is exactly the bid `intent` confirmed, and one this build may sign. */
export function checkEthereumBid(intent: SigningIntent, typedData: unknown, buildChainId: number): asserts intent is BidIntent {
  if (intent.kind !== "bid") mismatch("kind");
  const { account, asset, chainId, priceWei } = intent;
  if (!isEthereumChain(chainId) || chainId !== buildChainId) mismatch("chain");
  if (asset.kind !== "token" || !isTokenContract(asset.contract, chainId, account)) mismatch("contract");
  // A used NAME is bought, but no offer on one is made from here yet.
  if (asset.contract.toLowerCase() === landNetwork(chainId).nameRegistrar.toLowerCase()) mismatch("contract");
  if (priceWei <= 0n || priceWei > OFFERS_CEILING) mismatch("intent");
  const estate = asset.contract.toLowerCase() === landNetwork(chainId).estate.toLowerCase();
  if (estate ? !WORD.test(asset.extra ?? "") : (asset.extra ?? "0x") !== "0x") mismatch("intent");
  checkSigningIntent(intent, typedData);
  const domain = isRecord(typedData) && isRecord(typedData.domain) ? typedData.domain : {};
  if (lower(domain.verifyingContract) !== latestOffChainMarketplace(chainId).address) mismatch("domain");
}
