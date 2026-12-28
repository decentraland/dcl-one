// dcl-one's own CreditsManagerPolygon on Amoy: the manager tooling/dev.py's testnet profile names in
// CREDITS_MANAGER_CONTRACT, which the stack signs credits for. The Shop's settlement gate refuses the
// shared upstream one (0x8052…2fb3 in contracts.decentraland.org's `amoy` list). contracts.test.mts keeps
// this in step with dev.py.
export const AMOY_CREDITS_MANAGER = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c" as const;

export const AMOY_MANA = "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0" as const;
// The Decentraland contracts on Amoy a trade sends transactions to (contracts.decentraland.org's
// addresses.json under `amoy`), plus the token's own collection.
export const AMOY_TRADE_CONTRACTS = [
  AMOY_MANA,
  // The off-chain marketplaces V3, V2 and V1 (MarketplaceV5, V4 and V3 in that list), as the Shop names
  // them in library/ui/apps/shop/checkout/chain/contracts.ts.
  "0x36fd1434a6c4b8ade80c9847c1d15033ce34488c",
  "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7",
  "0x6ab20ae56673ed65f520b7be332aeb61b3ed727d",
  "0x0c8ad1f6aadf89d2eb19f01a100a6143108fe2b0", // MarketplaceV2: on-chain orders
  "0x4b66eab79cc03a96fb6275cfcdf23c0db431606d", // BidV2
  "0xe36abc9ec616c83caaa386541380829106149d68", // CollectionStore
];
/** Publishes creators' collections, and takes the fee in MANA. */
export const AMOY_COLLECTION_MANAGER = "0x5309ae874fc4eb21adcd63f8b6c3f766cc3b1849" as const;
/** What a publication names: they decide the collection's address, and who can approve it. */
export const AMOY_FORWARDER = "0x7b1fe9de545b22cb553766817b84d655ce8121c9" as const;
export const AMOY_COLLECTION_FACTORY = "0x802de0c509add2ee29de24de7225daaff4741c43" as const;
