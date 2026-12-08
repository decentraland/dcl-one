import { checksumAddress } from 'viem';

const WALLET_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Whether a value is a wallet address: `0x` and 40 hex characters. A mixed-case address must match its EIP-55 checksum,
 * so a mistyped character is caught before payouts go to a wallet nobody owns. All-lowercase or all-uppercase carry no checksum.
 */
export const isWalletAddress = (value: string) => {
  if (!WALLET_ADDRESS.test(value)) return false;
  const hex = value.slice(2);
  if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return true;
  return checksumAddress(value as `0x${string}`) === value;
};

export const shortAddress = (address: string) => `${address.slice(0, 7)}...${address.slice(-6)}`;
