// A token on Ethereum put up for sale, or a LAND for rent, as an email account's in-app wallet may sign it. A signed listing lets anyone take the
// token for what it names, for as long as it is open, so it is held to more than `signingIntent.ts` asks of any listing:
// this build's own Ethereum chain, the newest marketplace, one token of a collection such an account sells from, for MANA
// paid to the account itself, once, until exactly the date confirmed, and an Estate only with the fingerprint of what it holds.

import { landNetwork } from "../../land/contracts";
import { latestOffChainMarketplace } from "./contracts";
import { isRecord, lower, mismatch, uint, WORD } from "./intentParts";
import { soldCollections } from "./sendable";
import { isEthereumChain, OFFERS_CEILING } from "./sendIntent";
import { checkSigningIntent, type ListingIntent, type RentalIntent, type SigningIntent } from "./signingIntent";

/** Throws `IntentMismatchError` unless `typedData` is exactly the listing `intent` confirmed, and one this build may sign. */
export function checkEthereumListing(intent: SigningIntent, typedData: unknown, buildChainId: number): asserts intent is ListingIntent {
  if (intent.kind !== "listing") mismatch("kind");
  const { account, asset, beneficiary, chainId, expiresAtMs, price, uses } = intent;
  if (!isEthereumChain(chainId) || chainId !== buildChainId) mismatch("chain");
  if (asset.kind !== "token" || !soldCollections(chainId).includes(asset.contract.toLowerCase())) mismatch("contract");
  if (price.kind !== "mana" || price.wei <= 0n || price.wei > OFFERS_CEILING || uses !== 1 || lower(beneficiary) !== account.toLowerCase()) mismatch("intent");
  const estate = asset.contract.toLowerCase() === landNetwork(chainId).estate.toLowerCase();
  if (estate ? !WORD.test(asset.extra ?? "") : (asset.extra ?? "0x") !== "0x") mismatch("intent");
  checkSigningIntent(intent, typedData);
  const { domain, message } = typedData as { domain: unknown; message: { checks: { expiration: unknown } } };
  if (!isRecord(domain) || lower(domain.verifyingContract) !== latestOffChainMarketplace(chainId).address) mismatch("domain");
  if (uint(message.checks.expiration) !== BigInt(Math.floor(expiresAtMs / 1000))) mismatch("expiration");
}

/** Throws `IntentMismatchError` unless `typedData` is exactly the rental `intent` confirmed (`rentalIntent.ts`), on this build's chain. */
export function checkEthereumRental(intent: SigningIntent, typedData: unknown, buildChainId: number): asserts intent is RentalIntent {
  if (intent.kind !== "rentalListing") mismatch("kind");
  if (!isEthereumChain(intent.chainId) || intent.chainId !== buildChainId) mismatch("chain");
  checkSigningIntent(intent, typedData);
}
