
import type { ShopCoupon } from "@catalyst-api/market/ShopCoupon";

/** The off-chain marketplace asset types (`src/shop/evm/trade.rs`, `ASSET_TYPE_*`). */
export const ASSET_TYPE = { ERC20: 1, USD_PEGGED_MANA: 2, ERC721: 3, COLLECTION_ITEM: 4 } as const;

export type TradeAssetWire = {
  assetType: number;
  contractAddress: string;
  extra?: string;
  amount?: string;
  tokenId?: string;
  itemId?: string;
  value?: string;
  beneficiary?: string;
};

export type TradeChecksWire = {
  uses: number;
  /** Stored in milliseconds, signed and checked on chain in seconds. */
  expiration: number;
  effective: number;
  salt: string;
  contractSignatureIndex: number;
  signerSignatureIndex: number;
  allowedRoot?: string;
  externalChecks?: { contractAddress: string; selector: string; value: string; required: boolean }[];
};

export type SignedTrade = {
  id: string;
  chainId: number;
  contract: string;
  signer: string;
  signature: string;
  network?: string;
  type?: string;
  createdAt?: number;
  checks: TradeChecksWire;
  sent: TradeAssetWire[];
  received: TradeAssetWire[];
};

export type ListingCoupon = ShopCoupon;
