
export const U256_MAX = (1n << 256n) - 1n;

export function parseDecimal(text: unknown): bigint | null {
  if (typeof text !== "string" || text.length === 0 || text.length > 78 || !/^[0-9]+$/.test(text)) return null;
  const value = BigInt(text);
  return value <= U256_MAX ? value : null;
}

export function normalizeDecimal(text: unknown): string | null {
  const value = parseDecimal(text);
  return value === null ? null : value.toString();
}

export function inU256(value: bigint): boolean {
  return value >= 0n && value <= U256_MAX;
}

export function checkedU256(value: bigint): bigint | null {
  return inU256(value) ? value : null;
}

export function divCeil(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}
