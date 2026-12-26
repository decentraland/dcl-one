import { CHAIN, type ChainId } from "../../model/chain";

export type ShopChainSelection = {
  settlementChainId?: ChainId;
  ethereumChainId?: ChainId;
};

export function selectSettlementChain(selection: ShopChainSelection): ChainId {
  return selection.settlementChainId ?? CHAIN.POLYGON;
}

export function selectEthereumChain(selection: ShopChainSelection): ChainId {
  const fallback = selectSettlementChain(selection) === CHAIN.AMOY ? CHAIN.SEPOLIA : CHAIN.ETHEREUM;
  return selection.ethereumChainId ?? fallback;
}

/** Previous spenders remain recognizable for revocations and signature checks on their own chain. */
export function previousManagerAddresses(registry: string, built: string | null, current: string): string[] {
  const addresses = new Set([registry.toLowerCase()]);
  if (built) addresses.add(built.toLowerCase());
  addresses.delete(current.toLowerCase());
  return [...addresses];
}
