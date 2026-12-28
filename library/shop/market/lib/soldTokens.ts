// The tokens a call sells or rents, read from its bytes, by the rule the node applies to what it relays
// (services/catalyst/shop/src/reported.rs), and a rental beside it.
import { decodeFunctionData, type Abi, type Hex } from "viem";

import type { ChainId } from "../../model/chain";
import { sameAddress } from "../../model/address";
import { RENTALS_ABI } from "../../land/rentalsAbi";
import { LEGACY_ACCEPT_BID_ABI, LEGACY_BID, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI } from "./contracts";
import { ASSET_TYPE } from "./intentParts";

export type SoldToken = { contract: string; tokenId: bigint };

type Leg = { assetType: bigint | number; contractAddress: string; value: bigint };

const SALES: Abi = [
  ...MARKETPLACE_ABI.filter((item) => item.type === "function" && item.name === "accept"),
  ...LEGACY_MARKETPLACE_ABI.filter((item) => item.name === "executeOrder" || item.name === "safeExecuteOrder"),
  ...LEGACY_ACCEPT_BID_ABI,
  ...RENTALS_ABI.filter((item) => item.name === "acceptListing"),
];

/** Empty for a call that sells nothing: an approval, a cancellation, a plain transfer. */
export function soldTokens(chainId: number, to: string, data: string): SoldToken[] {
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi: SALES, data: data as Hex });
  } catch {
    return [];
  }
  const args = call.args ?? [];
  switch (call.functionName) {
    case "accept":
      return (args[0] as { sent: readonly Leg[]; received: readonly Leg[] }[])
        .flatMap((trade) => [...trade.sent, ...trade.received])
        .filter((leg) => BigInt(leg.assetType) === ASSET_TYPE.ERC721)
        .map((leg) => ({ contract: leg.contractAddress, tokenId: leg.value }));
    case "executeOrder":
    case "safeExecuteOrder":
      return [{ contract: args[0] as string, tokenId: args[1] as bigint }];
    case "safeTransferFrom": {
      // The legacy Bid contract settles a bid when it receives the token: a transfer to it is a sale, any other is not.
      const bids = LEGACY_BID[chainId as ChainId]?.address;
      return bids && sameAddress(args[1] as string, bids) ? [{ contract: to, tokenId: args[2] as bigint }] : [];
    }
    case "acceptListing": {
      const listing = args[0] as { contractAddress: string; tokenId: bigint };
      return [{ contract: listing.contractAddress, tokenId: listing.tokenId }];
    }
    default:
      return [];
  }
}
