// Signs an offer on a token on Ethereum with an email account's in-app wallet: the only typed data that wallet signs there.
// The everyday check (`managed-typed-data.ts`) takes Polygon alone, so a plain request never gets here. It is the account's
// confirmed bid, checked again by the signer against this build's chain, with the review, the switches and the account's
// sign-in read before signing, right before the wallet is asked (by the wallet, with nothing awaited in between) and after
// it answered. The signature is checked too: one that isn't the account's would be posted as an offer nobody could accept,
// after its approval was paid for.
import { recoverTypedDataAddress, type Hex } from "viem";

import { checkEthereumBid } from "@shop/market/lib/ethereumBid";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { BidIntent } from "@shop/market/lib/signingIntent";
import { ReviewEndedError } from "@shop/model/review";
import { DeadlineError, withDeadline } from "./deadline";
import { SendRefusedError, SIGNER_DEADLINE_MS } from "./sender";
import { SignInEndedError } from "./thirdweb";

export type OfferSignerDeps = {
  buildChainId: () => EthereumChainId;
  /** The switches and this browser's sign-in for `account`: its thirdweb session, or its Magic sign-in. */
  capable: (account: string) => boolean;
  /** Signs with that sign-in, asking `guard` right before the wallet is; null when there is none. */
  sign: (typedData: unknown, account: string, guard: () => void) => Promise<string | null>;
};

/** `live` is the confirmation (the screen's review): false once it has ended. */
export function createOfferSigner(deps: OfferSignerDeps) {
  return async function signOffer(account: string, typedData: unknown, intent: BidIntent, live: () => boolean): Promise<string> {
    const self = account.toLowerCase();
    const stillAllowed = () => {
      if (!live()) throw new ReviewEndedError();
      if (!deps.capable(self)) throw new SendRefusedError("capability");
    };
    stillAllowed();
    checkEthereumBid(intent, typedData, deps.buildChainId());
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
      // The review ending, or the capability going, says so, and so does a sign-in that ended while the wallet signed;
      // anything else (a wallet that failed, ran out of time or answered badly) is the wallet's.
      if (e instanceof ReviewEndedError || e instanceof SendRefusedError) throw e;
      if (e instanceof SignInEndedError) throw new SendRefusedError("capability");
      throw new SendRefusedError("signer");
    }
    if (!signature || signedBy.toLowerCase() !== self) throw new SendRefusedError("signer");
    stillAllowed();
    return signature;
  };
}
