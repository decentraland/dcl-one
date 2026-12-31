// dcl-one's own CreditsManagerPolygon on Amoy: the manager tooling/dev.py's testnet profile names in
// CREDITS_MANAGER_CONTRACT, which the stack signs credits for. The Shop's settlement gate refuses the
// shared upstream one (0x8052…2fb3 in contracts.decentraland.org's `amoy` list). contracts.test.mts keeps
// this in step with dev.py.
export const AMOY_CREDITS_MANAGER = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c" as const;

// Read-only balances from library/shop/land/contracts.ts and library/shop/checkout/chain/contracts.ts.
export const ETHEREUM_ASSETS = [
  "0x0f5d2fb29fb7d3cfee444a200298f468908cc942", // MANA
  "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d", // LAND
  "0x959e104e1a4db6317fa58f8295f586e1a978c297", // Estates
  "0x2a187453064356c898cae034eaed119e1663acb8", // NAMEs
] as const;
export const POLYGON_MANA = "0xa1c57f48f0deb89f569dfbe6e2b7f46d33606fd4";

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
/** Where creators sign their discounts, and end them; and what a discount of theirs names. */
export const AMOY_COUPON_MANAGER = "0x6c956587d9fe70032781edcdc626310648575382" as const;
export const AMOY_DISCOUNTS = "0x4ee8f6b87f4917a3bbc7c8bb3a06db8555f83db9" as const;
/** Publishes creators' collections, and takes the fee in MANA. */
export const AMOY_COLLECTION_MANAGER = "0x5309ae874fc4eb21adcd63f8b6c3f766cc3b1849" as const;
/** What a publication names: they decide the collection's address, and who can approve it. */
export const AMOY_FORWARDER = "0x7b1fe9de545b22cb553766817b84d655ce8121c9" as const;
export const AMOY_COLLECTION_FACTORY = "0x802de0c509add2ee29de24de7225daaff4741c43" as const;

// Sepolia, where LAND, Estates and NAMEs are: the `sepolia` list of the same file, as the Shop names them in
// library/shop/land/contracts.ts and library/shop/market/lib/contracts.ts.
export const SEPOLIA_MANA = "0xfa04d2e2ba9aec166c93dfeeba7427b2303befa9" as const;
/** The masks: the wearables there that the use cases sell and transfer. */
export const SEPOLIA_MASKS = "0x11a970e744ff69db8f461c2d0fc91d4293914301" as const;
export const SEPOLIA_LAND = "0x42f4ba48791e2de32f5fbf553441c2672864bb33" as const;
export const SEPOLIA_ESTATES = "0x369a7fbe718c870c79f99fb423882e8dd8b20486" as const;
export const SEPOLIA_NAMES = "0x7518456ae93eb98f3e64571b689c626616bb7f30" as const;
/** Registers new NAMEs, and takes the fee in MANA. */
export const SEPOLIA_NAME_SALES = "0xd2046364317c21fa8d121d84185c39e6e910cf89" as const;
export const SEPOLIA_RENTALS = "0xe70db6319e9cee3f604909bdade58d1f5c1cf702" as const;
/** The off-chain marketplaces V3 and V2. The second has the same address on Amoy. */
export const SEPOLIA_MARKETPLACES = ["0x257db44ac97789c16ab277eae87dcde0c246cc9f", "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7"] as const;
