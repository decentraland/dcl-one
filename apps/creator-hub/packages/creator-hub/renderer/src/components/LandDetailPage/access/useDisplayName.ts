import { useSelector } from '#store';

/** An address shortened to `0x1234…7890`, as access rows show it. */
export const shortAddress = (address: string) =>
  address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

/** Names an account by its loaded profile name, else by its shortened address, as a plain string for labels and confirms. */
export function useDisplayName() {
  const profiles = useSelector(state => state.profiles.data);
  return (address: string) => profiles[address]?.avatar?.name ?? shortAddress(address);
}
