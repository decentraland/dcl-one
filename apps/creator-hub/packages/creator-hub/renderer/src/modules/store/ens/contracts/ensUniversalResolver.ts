import { mainnet, sepolia } from 'viem/chains';
import type { Address } from 'viem';
import { ChainId } from '@dcl/schemas/dist/dapps/chain-id';

export const ensUniversalResolver: Partial<Record<ChainId, Address>> = {
  [ChainId.ETHEREUM_MAINNET]: mainnet.contracts.ensUniversalResolver.address,
  [ChainId.ETHEREUM_SEPOLIA]: sepolia.contracts.ensUniversalResolver.address,
};
