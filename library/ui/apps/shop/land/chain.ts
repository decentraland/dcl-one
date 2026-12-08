
import type { ChainId } from "@shop/model/chain";
import { selectLandChain } from "@shop/land/contracts";
import { shopChainEnvironment } from "../../../../web-core/shop-chain-env";

/** The Ethereum network the Shop's LAND and NAME flows run on: a test or local build's page override, else the Shop's own (`ethereumChainId`). */
export function landChainId(): ChainId {
  return selectLandChain(shopChainEnvironment());
}
