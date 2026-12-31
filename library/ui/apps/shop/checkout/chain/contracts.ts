import { createShopContracts } from "@shop/checkout/chain/contracts";
import { buildCreditsManager } from "@web-core/shop-chain-env";
import { configuredCreditsManager } from "./config";

export { COLLECTION_V2_DOMAIN, type ChainContracts, type ContractInfo, type MetaTxStyle, type OffChainMarketplace } from "@shop/checkout/chain/contracts";

export const { chainContracts, replacedCreditsManagers, requireContracts, allContracts, contractAt } =
  createShopContracts(configuredCreditsManager, undefined, buildCreditsManager);
