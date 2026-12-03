import { parseManaWei, WEI_PER_MANA } from "../model/money";

export type PriceBand = "cheaper" | "normal" | "expensive";

/** Classify an exact catalogue MANA price; missing or invalid amounts have no band. */
export function manaPriceBand(value: unknown): PriceBand | null {
  const price = parseManaWei(value);
  if (price === null) return null;
  if (price < 10n * WEI_PER_MANA) return "cheaper";
  if (price > 100n * WEI_PER_MANA) return "expensive";
  return "normal";
}

/** Credits are whole units; do not convert them to MANA or classify an unknown amount. */
export function creditsPriceBand(value: unknown): PriceBand | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  if (value < 10) return "cheaper";
  if (value > 100) return "expensive";
  return "normal";
}
