// Mirrors src/shop/types.rs `EvmAddress`: 0x + 40 hex digits, compared by bytes, printed lowercase.

export type EvmAddress = `0x${string}` & { readonly __evmAddress: true };

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function parseEvmAddress(text: unknown): EvmAddress | null {
  if (typeof text !== "string" || !ADDRESS.test(text)) return null;
  return text.toLowerCase() as EvmAddress;
}

export function evmAddress(text: string): EvmAddress {
  const parsed = parseEvmAddress(text);
  if (!parsed) throw new TypeError(`not an EVM address: ${text}`);
  return parsed;
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/**
 * What an account is called: the name of its profile, or its short address without one. Only a claimed NAME is unique, so any
 * other carries the end of its address ("Ada#b0b1"). Characters that draw nothing are left out of a name, and one made
 * only of them, or written as an address, counts as none.
 */
export function accountLabel(address: string, profile: { name?: string | null; claimed?: boolean | null } | null | undefined): string {
  const name = (profile?.name ?? "").replace(/[\p{Cf}\p{Cc}]/gu, "").trim();
  if (profile?.claimed && name) return name;
  const own = name.replace(/#[0-9a-f]{4}$/i, "").trim();
  return !own || /^0x/i.test(own) ? shortAddress(address) : `${own}#${address.slice(-4)}`;
}
