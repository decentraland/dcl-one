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

type NamedProfile = { name?: string | null; claimed?: boolean | null } | null | undefined;

// What draws nothing of its own. The joiners and selectors among it shape the characters beside them (an emoji of several),
// so a name keeps those, and is read without them.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/gu;
const SHAPES = /[\u200c\u200d\ufe00-\ufe0f\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
/** "#b0b1" at the end of a name, with whatever is unseen in it or after it. */
const ENDING_TAG = new RegExp(String.raw`[#\uff03\ufe5f]U*(?:[0-9a-f]U*){3}[0-9a-f](?:\s|U)*$`.replaceAll("U", UNSEEN.source), "iu");
/** An address, whole or short: "0x5a5a…b0b1". Not "0xAlice". */
const ADDRESS_SHAPED = /^0x[0-9a-f]*(?:[\s.\u2025\u2026\u22ef\u00b7*_-]+[0-9a-f]*)*$/i;

const reads = (name: string) => name.replace(UNSEEN, "").trim();
const isSeen = (name: string) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(reads(name));

/**
 * What an account is called: the name of its profile, or its short address without one. Only a claimed NAME is one account's,
 * so any other comes with the end of its address as its `tag` ("#b0b1"), which a narrow place must not cut. The tag is
 * always the address's: those a name brings at its end are dropped. A name with nothing to see, or written as an address,
 * counts as none.
 */
export function accountName(address: string, profile: NamedProfile): { name: string; tag: string } {
  let name = (profile?.name ?? "").replace(UNSEEN, (unseen) => (SHAPES.test(unseen) ? unseen : "")).trim();
  if (profile?.claimed && isSeen(name)) return { name, tag: "" };
  for (let bare = name; (bare = name.replace(ENDING_TAG, "").trim()) !== name; ) name = bare;
  return !isSeen(name) || ADDRESS_SHAPED.test(reads(name)) ? { name: shortAddress(address), tag: "" } : { name, tag: `#${address.slice(-4)}` };
}

/** `accountName` in one text: "Ada", "Ada#b0b1" or "0x5a5a…b0b1". */
export function accountLabel(address: string, profile: NamedProfile): string {
  const { name, tag } = accountName(address, profile);
  return name + tag;
}
