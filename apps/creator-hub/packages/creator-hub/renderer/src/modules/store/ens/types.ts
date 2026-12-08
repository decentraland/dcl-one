import { type ChainId } from '@dcl/schemas/dist/dapps/chain-id';
import { type Network } from '@dcl/schemas/dist/dapps/network';
import { type ProviderType } from '@dcl/schemas/dist/dapps/provider-type';

export type NetworkData = {
  mana: number;
  chainId: ChainId;
};

export type Networks = {
  [Network.ETHEREUM]: NetworkData;
  [Network.MATIC]: NetworkData;
};

export interface Wallet {
  address: string;
  networks: Networks;
  network: Network;
  chainId: ChainId;
  providerType: ProviderType;
}

export enum ENSProvider {
  DCL = 'dcl',
  ENS = 'ens',
}

export type ENS = {
  nftOwnerAddress: string;
  ensOwnerAddress: string;
  name: string;
  subdomain: string;
  provider: ENSProvider;
  tokenId: string;
  /**
   * For DCL names, the effective resolver returned by content resolution on success;
   * otherwise the direct registry resolver, which may be zero for wildcard names.
   * External names do not populate this field. Do not use it to select a write target.
   */
  resolver: string;
  content: string;

  ipfsHash?: string;

  landId?: string;

  ensAddressRecord?: string;
  userPermissions?: string[];
  size?: string;
};

export enum USER_PERMISSIONS {
  DEPLOYMENT = 'deployment',
  STREAMING = 'streaming',
}

export type ContributableDomain = {
  name: string;
  user_permissions: USER_PERMISSIONS[];
  owner: string;
  size: string;
};

export type ContractData = {
  abi: readonly object[];
  address: string;
  name: string;
  version: string;
  chainId: ChainId;
};
