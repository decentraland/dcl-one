// Signs an offer on a token on Ethereum, or the listing of one for sale or for rent, with an email account's in-app wallet: the only typed data
// that wallet signs there.
// The everyday check (`managed-typed-data.ts`) takes Polygon alone, so a plain request never gets here. It is the account's
// confirmed bid or listing, checked again by the signer against this build's chain. The review, the switches and the account's wallet
// (still the one the offer was confirmed with, on the same sign-in: `walletHeld`) are read before signing, right before the
// wallet is asked (by the wallet, with nothing awaited in between) and once its signature was checked. The signature is
// checked too: one that isn't the account's would be posted as an offer or a listing nobody could take, after its approval
// was paid for.
import { recoverTypedDataAddress, type Hex } from "viem";

import { checkEthereumBid } from "@shop/market/lib/ethereumBid";
import { checkEthereumListing, checkEthereumRental } from "@shop/market/lib/ethereumListing";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { BidIntent, ListingIntent, RentalIntent } from "@shop/market/lib/signingIntent";
import { ReviewEndedError } from "@shop/model/review";
import { DeadlineError, withDeadline } from "./deadline";
import { SendRefusedError, SIGNER_DEADLINE_MS } from "./sender";
import { SignInEndedError } from "./thirdweb";

export type OfferSignerDeps = {
  buildChainId: () => EthereumChainId;
  /** Whether `account`'s wallet here, with the switches on, is still the one the confirmed trade was held to (`walletHeld`). */
  held: (confirmed: object, account: string) => boolean;
  /** Signs with that sign-in, asking `guard` right before the wallet is; null when there is none. */
  sign: (typedData: unknown, account: string, guard: () => void) => Promise<string | null>;
};

/** `live` is the confirmation (the screen's review): false once it has ended. */
export function createOfferSigner(deps: OfferSignerDeps) {
  return async function signOffer(account: string, typedData: unknown, intent: BidIntent | ListingIntent | RentalIntent, live: () => boolean): Promise<string> {
    const self = account.toLowerCase();
    const stillAllowed = () => {
      if (!live()) throw new ReviewEndedError();
      if (!deps.held(intent, self)) throw new SendRefusedError("capability");
    };
    stillAllowed();
    if (intent.kind === "listing") checkEthereumListing(intent, typedData, deps.buildChainId());
    else if (intent.kind === "rentalListing") checkEthereumRental(intent, typedData, deps.buildChainId());
    else checkEthereumBid(intent, typedData, deps.buildChainId());
    if (intent.account.toLowerCase() !== self) throw new SendRefusedError("intent");
    let signature: string | null;
    let signedBy: string;
    try {
      signature = await withDeadline(SIGNER_DEADLINE_MS, (signal) =>
        deps.sign(typedData, self, () => {
          if (signal.aborted) throw new DeadlineError();
          stillAllowed();
        }),
      );
      signedBy = signature ? await recoverTypedDataAddress({ ...(typedData as Parameters<typeof recoverTypedDataAddress>[0]), signature: signature as Hex }) : "";
    } catch (e) {
      // The review ending, or the wallet no longer holding, says so, and so does a sign-in that ended while the wallet
      // signed. Otherwise, once what the offer holds to is read again (it may have ended while the wallet failed), the
      // failure is the wallet's: it failed, ran out of time or answered badly.
      if (e instanceof ReviewEndedError || e instanceof SendRefusedError) throw e;
      stillAllowed();
      throw new SendRefusedError(e instanceof SignInEndedError ? "capability" : "signer");
    }
    // Read again before the signature is: a wrong one is the wallet's only while the offer still holds, as in the catch.
    stillAllowed();
    if (!signature || signedBy.toLowerCase() !== self) throw new SendRefusedError("signer");
    return signature;
  };
}
