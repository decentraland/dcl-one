// from: shop@94584a5c:app/src/lib/currency.ts, app/src/lib/payment-options.ts (manaForRemainder),
//       app/src/lib/api.ts (usdWeiToCents), app/src/lib/mana-rate.ts, app/src/lib/cart-checkout.ts
// Mirrors src/shop/types.rs `UsdCents`, `ManaWei` and `ManaUsdRate`: exact integers, the same rounding
// rules and the same refusals (null where Rust answers None). The pinned vectors are
// tests/fixtures/shop/rounding-vectors.json, checked by money.test.ts as the Rust tests check them.
// Bounds: Rust holds cents in an i64; here they are refused past Number.MAX_SAFE_INTEGER rather than
// rounded. MANA is a bigint bounded to U256 like the Rust type.

import { checkedU256, divCeil, inU256, parseDecimal } from "./decimal";

export type UsdCents = number & { readonly __usdCents: true };
export type ManaWei = bigint & { readonly __manaWei: true };

/** One credit is ten US cents (upstream `USD_CENTS_PER_CREDIT`). */
export const CENTS_PER_CREDIT = 10;
export const WEI_PER_MANA = 10n ** 18n;
const USD_WEI_PER_CENT = 10n ** 16n;
const BPS = 10_000n;
const PPM = 1_000_000n;
export const COUPON_PPM = 1_000_000;

export const ZERO_CENTS = 0 as UsdCents;
export const ZERO_MANA = 0n as ManaWei;

function safeCents(n: number): UsdCents | null {
  return Number.isSafeInteger(n) ? (n as UsdCents) : null;
}

export function usdCents(value: number): UsdCents {
  const cents = safeCents(value);
  if (cents === null) throw new RangeError(`not a whole number of cents: ${value}`);
  return cents;
}

export function parseUsdCents(value: unknown): UsdCents | null {
  return typeof value === "number" ? safeCents(value) : null;
}

export function centsFromCredits(credits: number): UsdCents | null {
  return Number.isSafeInteger(credits) ? safeCents(credits * CENTS_PER_CREDIT) : null;
}

function remEuclid(cents: number): number {
  return ((cents % CENTS_PER_CREDIT) + CENTS_PER_CREDIT) % CENTS_PER_CREDIT;
}

/** Credits for anything the buyer holds: a balance, a held amount (upstream `Math.floor(cents / 10)`). */
export function creditsFloor(cents: UsdCents): number {
  return (cents - remEuclid(cents)) / CENTS_PER_CREDIT;
}

/** Credits for anything the buyer must cover: a price, a charge (upstream `Math.ceil(cents / 10)`). */
export function creditsCeil(cents: UsdCents): number {
  return creditsFloor(cents) + (remEuclid(cents) !== 0 ? 1 : 0);
}

/** What a quoted price is debited at: up to the next whole credit (upstream `chargeForQuote`). */
export function chargeForQuote(quoted: UsdCents): UsdCents | null {
  if (quoted <= 0) return null;
  return safeCents(creditsCeil(quoted) * CENTS_PER_CREDIT);
}

/** The credits leg a balance can fund in a mixed payment: whole credits only. */
export function wholeCreditsFloor(cents: UsdCents): UsdCents {
  return (creditsFloor(cents) * CENTS_PER_CREDIT) as UsdCents;
}

/** The whole-credit part in cents when the balance can pay part of the quoted price. */
export function splitLeg(balance: UsdCents | null | undefined, priceCents: UsdCents): UsdCents | null {
  if (balance == null || balance <= 0) return null;
  const leg = wholeCreditsFloor(balance);
  return leg > 0 && leg < priceCents ? leg : null;
}

export function addCents(a: UsdCents, b: UsdCents): UsdCents | null {
  return safeCents(a + b);
}

export function subCents(a: UsdCents, b: UsdCents): UsdCents | null {
  return safeCents(a - b);
}

export function mulCents(a: UsdCents, n: number): UsdCents | null {
  return Number.isSafeInteger(n) ? safeCents(a * n) : null;
}

/** Upstream shop `usdWeiToCents`: a USD-pegged amount (1e18 = $1) in cents, rounded up. */
export function centsFromUsdWeiCeil(usdWei: bigint): UsdCents | null {
  if (!inU256(usdWei)) return null;
  const cents = divCeil(usdWei, USD_WEI_PER_CENT);
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? (Number(cents) as UsdCents) : null;
}

function keptPpm(discountPpm: number): bigint | null {
  if (!Number.isInteger(discountPpm) || discountPpm < 0 || discountPpm > 0xffff_ffff) return null;
  const ppm = BigInt(discountPpm);
  return PPM - (ppm < PPM ? ppm : PPM);
}

/** Upstream shop `discountedUsdCents`: the price after a rate coupon of `discountPpm`, rounded up. */
export function discountedCents(cents: UsdCents, discountPpm: number): UsdCents | null {
  if (cents <= 0) return cents;
  const kept = keptPpm(discountPpm);
  if (kept === null) return null;
  const result = (BigInt(cents) * kept + PPM - 1n) / PPM;
  return result <= BigInt(Number.MAX_SAFE_INTEGER) ? (Number(result) as UsdCents) : null;
}

export function manaWei(value: bigint | string): ManaWei {
  const parsed = parseManaWei(value);
  if (parsed === null) throw new RangeError(`not a MANA amount in wei: ${String(value)}`);
  return parsed;
}

/** A wire amount (decimal string, as serde writes a U256) or an in-memory bigint. */
export function parseManaWei(value: unknown): ManaWei | null {
  if (typeof value === "bigint") return inU256(value) ? (value as ManaWei) : null;
  const parsed = parseDecimal(value);
  return parsed === null ? null : (parsed as ManaWei);
}

/** A typed MANA amount ("12.5") as exact wei; null for anything that is not a positive amount a contract can take, with at most 18 decimals. */
export function parseManaInput(text: string): ManaWei | null {
  const t = text.trim();
  if (!/^\d+(\.\d{1,18})?$/.test(t)) return null;
  const [whole, fraction = ""] = t.split(".");
  const wei = BigInt(whole!) * 10n ** 18n + BigInt(fraction.padEnd(18, "0") || "0");
  return wei > 0n && inU256(wei) ? (wei as ManaWei) : null;
}

/**
 * What a MANA field holds while it is typed, as exact wei. "2." and ".5" are amounts too, on the way to "2.5" or whole;
 * anything else is not. The field keeps what was typed: dropping a character could turn one amount into another, "2,5"
 * into 25 or "1.000,50" into 1.0005.
 */
export function parseTypedMana(text: string): ManaWei | null {
  return parseManaInput(text.trim().replace(/^(\d+)\.$/, "$1").replace(/^\.(?=\d)/, "0."));
}

/** What is wrong with a typed MANA amount that isn't one; nothing while it is still zero, as "0." on the way to "0.5". */
export function typedManaProblem(text: string): string | undefined {
  const typed = text.trim();
  if (/^0*\.?0*$/.test(typed) || parseTypedMana(typed) !== null) return undefined;
  if (/^\d*\.\d{19,}$/.test(typed)) return "MANA has up to 18 decimals.";
  if (/^\d+\.?\d*$/.test(typed)) return "This amount is too large.";
  return "Enter a MANA amount, with a point for decimals, such as 2.5.";
}

/**
 * An amount the page shows with thousands commas (`formatMana(amount, { group: true })`, such as "1,234.5"), typed back to
 * confirm it: its commas are dropped only when they group whole thousands from a first digit that isn't a zero, so "0,500",
 * "1,23" and "2,5" stay refused. Only for confirming an amount that is shown: a field where a price is entered keeps
 * `parseTypedMana`'s strict reading.
 */
export function parseRetypedMana(text: string): ManaWei | null {
  return parseTypedMana(ungrouped(text));
}

/** `typedManaProblem` for an amount typed back as `parseRetypedMana` reads it. */
export function retypedManaProblem(text: string): string | undefined {
  return typedManaProblem(ungrouped(text));
}

const ungrouped = (typed: string) => (/^\s*[1-9]\d{0,2}(,\d{3})+(\.\d*)?\s*$/.test(typed) ? typed.replace(/,/g, "") : typed);

export function manaToWire(value: ManaWei): string {
  return value.toString();
}

export function manaFromWhole(whole: number | bigint): ManaWei {
  return manaWei(BigInt(whole) * WEI_PER_MANA);
}

export function addMana(a: ManaWei, b: ManaWei): ManaWei | null {
  return checkedU256(a + b) as ManaWei | null;
}

export function mulMana(a: ManaWei, n: number): ManaWei | null {
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return checkedU256(a * BigInt(n)) as ManaWei | null;
}

/**
 * The MANA/USD reference rate: the marketplace's `manaUsdAggregator` answer (USD per MANA scaled by
 * 10^decimals). Null for a zero answer or more than 36 decimals, as `ManaUsdRate::new`.
 */
export type ManaUsdRate = { readonly rate: bigint; readonly decimals: number };

export function manaUsdRate(rate: bigint, decimals: number): ManaUsdRate | null {
  const ok = inU256(rate) && rate !== 0n && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;
  return ok ? { rate, decimals } : null;
}

function pow10(decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  return checkedU256(10n ** BigInt(decimals));
}

/**
 * Upstream `oracle.usdCentsToManaWei`: `cents * 1e18 / 100`, times `10^decimals / rate`, then
 * `(10000 + bufferBps) / 10000`, each step flooring. Null where upstream throws or on overflow.
 */
export function manaFromUsdCents(cents: UsdCents, rate: bigint, decimals: number, bufferBps: number): ManaWei | null {
  if (cents <= 0 || rate <= 0n || !inU256(rate)) return null;
  if (!Number.isInteger(bufferBps) || bufferBps < 0 || bufferBps > 0xffff_ffff) return null;
  const usdWei = checkedU256(BigInt(cents) * WEI_PER_MANA);
  const scale = pow10(decimals);
  if (usdWei === null || scale === null) return null;
  const scaled = checkedU256((usdWei / 100n) * scale);
  if (scaled === null) return null;
  const buffered = checkedU256((scaled / rate) * (BPS + BigInt(bufferBps)));
  return buffered === null ? null : ((buffered / BPS) as ManaWei);
}

/** Upstream shop `manaWeiToUsdCents`: USD wei `= wei * rate / 10^decimals` (flooring), cents up. */
export function manaUsdCentsCeil(wei: ManaWei, rate: ManaUsdRate): UsdCents | null {
  const scale = pow10(rate.decimals);
  const product = checkedU256(wei * rate.rate);
  if (scale === null || product === null) return null;
  return centsFromUsdWeiCeil(product / scale);
}

/** Upstream shop `readTradeManaPriceWei`: the MANA a USD-pegged amount settles for, flooring. */
export function manaFromUsdWei(usdWei: bigint, rate: ManaUsdRate): ManaWei | null {
  const scale = pow10(rate.decimals);
  const product = scale === null ? null : checkedU256(usdWei * scale);
  return product === null ? null : ((product / rate.rate) as ManaWei);
}

/** Upstream shop `discountedManaWei`: the amount after a rate coupon, rounded up. */
export function discountedMana(wei: ManaWei, discountPpm: number): ManaWei | null {
  const kept = keptPpm(discountPpm);
  const product = kept === null ? null : checkedU256(wei * kept);
  return product === null ? null : (divCeil(product, PPM) as ManaWei);
}

/** Upstream `applyCapHeadroom`: `quoted * pct / 100`, flooring. */
export function withCapHeadroom(wei: ManaWei, headroomPct: number): ManaWei | null {
  if (!Number.isInteger(headroomPct) || headroomPct < 0) return null;
  const product = checkedU256(wei * BigInt(headroomPct));
  return product === null ? null : ((product / 100n) as ManaWei);
}

/**
 * Upstream shop `manaForRemainder`: the MANA that covers `remainder` of a purchase whose whole `price`
 * costs `priceWei`, rounded up so a mixed payment never under-funds the price.
 */
export function manaForRemainder(remainder: UsdCents, price: UsdCents, priceWei: ManaWei): ManaWei | null {
  if (remainder <= 0 || price <= 0) return ZERO_MANA;
  if (remainder >= price) return priceWei;
  const numerator = checkedU256(priceWei * BigInt(remainder));
  return numerator === null ? null : (divCeil(numerator, BigInt(price)) as ManaWei);
}

/**
 * Exact MANA: every significant digit of the 18 decimals, trailing zeros dropped ("2.3", "0.000000000000000001").
 * A displayed conversion is never the charge, so nothing here rounds.
 */
export function formatMana(wei: ManaWei, opts: { group?: boolean; decimals?: number } = {}): string {
  const whole = wei / WEI_PER_MANA;
  let fraction = (wei % WEI_PER_MANA).toString().padStart(18, "0");
  if (opts.decimals != null) fraction = fraction.slice(0, opts.decimals);
  fraction = fraction.replace(/0+$/, "");
  const wholeText = opts.group ? whole.toLocaleString("en-US") : whole.toString();
  return fraction ? `${wholeText}.${fraction}` : wholeText;
}

const SHORT_UNITS = [
  [1_000_000_000n, "B"],
  [1_000_000n, "M"],
  [1_000n, "K"],
] as const;

/**
 * A MANA balance for a tight space: whole to two decimals under 10,000 ("9,999.99"), then in thousands, millions or
 * billions ("12.34K", "1.23M"), never rounded up. Lossy: pair it with the full amount, in a title and for a reader.
 */
export function formatManaShort(wei: ManaWei): string {
  const whole = wei / WEI_PER_MANA;
  const unit = whole < 10_000n ? undefined : SHORT_UNITS.find(([size]) => whole >= size);
  return unit ? formatMana((wei / unit[0]) as ManaWei, { group: true, decimals: 2 }) + unit[1] : formatMana(wei, { group: true, decimals: 2 });
}

const WEI_PER_CENT_MANA = WEI_PER_MANA / 100n;

/**
 * A MANA amount as the Shop shows it: grouped, at most two decimals ("19.42", "1,500"), as upstream's
 * `formatMana` (shop@71433483:app/src/lib/mana-format.ts). Rounded up, so a shown price never reads below
 * what the wallet is asked for; `formatMana` keeps the exact amount.
 */
export function formatManaPrice(wei: ManaWei): string {
  if (wei <= 0n) return formatMana(wei, { group: true });
  return formatMana((divCeil(wei, WEI_PER_CENT_MANA) * WEI_PER_CENT_MANA) as ManaWei, { group: true });
}

/**
 * A MANA price on a card or an item panel: as `formatManaPrice` (grouped, at most two decimals, rounded up), except an
 * amount under 0.01, which keeps its first two significant digits, rounded up ("0.0013", "0.000000000000000001"),
 * so a copy resold for a few wei reads as what it is, never as 0.01 or as free.
 */
export function formatManaCardPrice(wei: ManaWei): string {
  if (wei <= 0n || wei >= WEI_PER_CENT_MANA) return formatManaPrice(wei);
  const step = 10n ** BigInt(Math.max(wei.toString().length - 2, 0));
  return formatMana((divCeil(wei, step) * step) as ManaWei, { group: true });
}

/** "$12.34" from exact cents. */
export function formatUsd(cents: UsdCents): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}
