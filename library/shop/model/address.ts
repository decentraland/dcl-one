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

/**
 * Where a token is lost though nothing refuses it: the zero address, the precompiles and the other low addresses (`0x…01`,
 * `0x…dEaD`), and `0xdead…0000`. Nobody holds a key for them.
 */
export function isBurnAddress(address: string): boolean {
  return ADDRESS.test(address) && (BigInt(address) < 65_536n || address.toLowerCase() === "0xdead000000000000000000000000000000000000");
}

/** Whether `code`, as `eth_getCode` answers it, makes the address a contract: an account that only borrows code (EIP-7702) still has its own key. */
export function isContractCode(code: string): boolean {
  const lower = code.toLowerCase();
  return lower !== "0x" && !lower.startsWith("0xef0100");
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

type NamedProfile = { name?: string | null; claimed?: boolean | null } | null | undefined;

// What draws nothing of its own. The joiners and selectors among it shape the characters beside them (an emoji of several),
// so a name keeps those, and is read without them.
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\u2800]/u;
const ALL_UNSEEN = new RegExp(UNSEEN.source, "gu");
const SHAPES = /[\u200c\u200d\ufe00-\ufe0f\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
/** An address, whole or short: "0x5a5a…b0b1". Not "0xAlice". */
const ADDRESS_SHAPED = /^0x[0-9a-f\s.\u2025\u2026\u22ef\u00b7*_-]*$/i;

const reads = (name: string) => name.replace(ALL_UNSEEN, "").trim();
const isSeen = (name: string) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(reads(name));

/** What a character reads as: "c" for a wide or a bold one. */
const plain = (char: string) => char.normalize("NFKC").toLowerCase();
const isSpace = (char: string) => char.trim() === "" || UNSEEN.test(char);
const isOver = (char: string) => UNSEEN.test(char) || /\p{M}/u.test(char);

/**
 * A name without the tags at its end ("#b0b1"), whatever spaces are between them and whatever is unseen or drawn over their
 * characters. It walks back from the end once: the name is somebody else's to write, however long.
 */
function withoutTags(name: string): string {
  const chars = Array.from(name);
  let end = chars.length;
  let at = end;
  for (;;) {
    while (at > 0 && isSpace(chars[at - 1]!)) at--;
    // "#b0b1" read backwards: four digits, then the sign.
    for (const part of ["digit", "digit", "digit", "digit", "sign"]) {
      while (at > 0 && isOver(chars[at - 1]!)) at--;
      const char = at > 0 ? plain(chars[at - 1]!) : "";
      if (!(part === "sign" ? char === "#" : /^[0-9a-f]$/.test(char))) return chars.slice(0, end).join("").trim();
      at--;
    }
    end = at;
  }
}

/**
 * What an account is called: the name of its profile, or its short address without one. Only a claimed NAME is one account's,
 * so any other comes with the end of its address as its `tag` ("#b0b1"), which a narrow place must not cut. The tag is
 * always the address's: those a name brings at its end are dropped. A name with nothing to see, or written as an address,
 * counts as none.
 */
export function accountName(address: string, profile: NamedProfile): { name: string; tag: string } {
  const given = (profile?.name ?? "").replace(ALL_UNSEEN, (unseen) => (SHAPES.test(unseen) ? unseen : "")).trim();
  if (profile?.claimed && isSeen(given)) return { name: given, tag: "" };
  const name = withoutTags(given);
  return !isSeen(name) || ADDRESS_SHAPED.test(reads(name)) ? { name: shortAddress(address), tag: "" } : { name, tag: `#${address.slice(-4).toLowerCase()}` };
}

/** `accountName` in one text: "Ada", "Ada#b0b1" or "0x5a5a…b0b1". */
export function accountLabel(address: string, profile: NamedProfile): string {
  const { name, tag } = accountName(address, profile);
  return name + tag;
}
