// Signs an offer on a token on Ethereum with an email account's in-app wallet: the only typed data that wallet signs there.
// The everyday check (`managed-typed-data.ts`) takes Polygon alone, so a plain request never gets here. It is the account's
// confirmed bid, checked again by the signer against this build's chain, with the switch and the thirdweb session read
// before and after signing. The signature is checked too: one that isn't the account's would be posted as an offer nobody
// could accept, after its approval was paid for.
import { recoverTypedDataAddress, type Hex } from "viem";

import { checkEthereumBid } from "@shop/market/lib/ethereumBid";
import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import type { BidIntent } from "@shop/market/lib/signingIntent";
import { withDeadline } from "./deadline";
import { SendRefusedError, SIGNER_DEADLINE_MS } from "./sender";

export type OfferSignerDeps = {
  buildChainId: () => EthereumChainId;
  /** The switches and this browser's sign-in for `account`: its thirdweb session, or its Magic sign-in. */
  capable: (account: string) => boolean;
  /** Signs with that session; null when there is none. */
  sign: (typedData: unknown, account: string) => Promise<string | null>;
};

export function createOfferSigner(deps: OfferSignerDeps) {
  return async function signOffer(account: string, typedData: unknown, intent: BidIntent): Promise<string> {
    const self = account.toLowerCase();
    const stillAllowed = () => {
      if (!deps.capable(self)) throw new SendRefusedError("capability");
    };
    stillAllowed();
    checkEthereumBid(intent, typedData, deps.buildChainId());
    if (intent.account.toLowerCase() !== self) throw new SendRefusedError("intent");
    let signature: string | null;
    let signedBy: string;
    try {
      signature = await withDeadline(SIGNER_DEADLINE_MS, () => deps.sign(typedData, self));
      signedBy = signature ? await recoverTypedDataAddress({ ...(typedData as Parameters<typeof recoverTypedDataAddress>[0]), signature: signature as Hex }) : "";
    } catch {
      throw new SendRefusedError("signer");
    }
    if (!signature || signedBy.toLowerCase() !== self) throw new SendRefusedError("signer");
    stillAllowed();
    return signature;
  };
}
