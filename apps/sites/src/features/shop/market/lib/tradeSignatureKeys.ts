import { encodeAbiParameters, hashTypedData, keccak256, parseAbi, type Hex } from "viem";
import { marketplaceForTrade } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { OFFCHAIN_MARKETPLACE_TYPES, tradeDomain } from "./trades";

/** Whether a trade was cancelled, by one of its keys. */
export const CANCELLED_SIGNATURES_ABI = parseAbi(["function cancelledSignatures(bytes32) view returns (bool)"]);

/**
 * The keys a Decentraland marketplace may record a trade's uses and cancellation under, one per generation of the
 * contract: the signature's hash (the first), `keccak256(abi.encode(signer, keccak256(signature)))` (since the
 * contract keyed them per signer), and `keccak256(abi.encode(signer, digest))` on the EIP-712 digest of the trade (the
 * newest). A trade is recorded under one of them only, so reading all three always answers: a hit in any is the trade's.
 */
export function tradeSignatureKeys(trade: OnChainTrade, marketplace: string, chainId: number): Hex[] {
  const market = marketplaceForTrade({ contract: marketplace, chainId });
  const hashed = keccak256(trade.signature);
  const perSigner = (handle: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [trade.signer, handle]));
  const keys: Hex[] = [hashed, perSigner(hashed)];
  if (market) {
    const digest = hashTypedData({
      domain: tradeDomain(market),
      types: OFFCHAIN_MARKETPLACE_TYPES,
      primaryType: "Trade",
      message: {
        checks: {
          uses: trade.checks.uses,
          expiration: trade.checks.expiration,
          effective: trade.checks.effective,
          salt: trade.checks.salt,
          contractSignatureIndex: trade.checks.contractSignatureIndex,
          signerSignatureIndex: trade.checks.signerSignatureIndex,
          allowedRoot: trade.checks.allowedRoot,
          externalChecks: trade.checks.externalChecks,
        },
        sent: trade.sent.map((a) => ({ assetType: a.assetType, contractAddress: a.contractAddress, value: a.value, extra: a.extra })),
        received: trade.received.map((a) => ({ assetType: a.assetType, contractAddress: a.contractAddress, value: a.value, extra: a.extra, beneficiary: a.beneficiary })),
      },
    } as never);
    keys.push(perSigner(digest));
  }
  return keys;
}
