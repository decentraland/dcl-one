import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  addMana,
  centsFromCredits,
  centsFromUsdWeiCeil,
  chargeForQuote,
  creditsCeil,
  creditsFloor,
  discountedCents,
  discountedMana,
  formatMana,
  formatManaCardPrice,
  formatManaPrice,
  formatManaShort,
  formatUsd,
  manaForRemainder,
  manaFromUsdCents,
  manaFromUsdWei,
  manaFromWhole,
  manaUsdCentsCeil,
  manaUsdRate,
  manaWei,
  parseManaInput,
  parseRetypedMana,
  parseTypedMana,
  retypedManaProblem,
  typedManaProblem,
  parseManaWei,
  splitLeg,
  usdCents,
  wholeCreditsFloor,
  withCapHeadroom,
  type UsdCents,
} from "./money";
import { U256_MAX } from "./decimal";

type Vectors = Record<string, { cases: unknown[]; refused?: unknown[] }>;

const vectors = JSON.parse(
  readFileSync(join(__dirname, "../../../services/catalyst/tests/fixtures/shop/rounding-vectors.json"), "utf8"),
) as Vectors;

function pairs(name: string): [number, number][] {
  return vectors[name]!.cases as [number, number][];
}

function rows(name: string): Record<string, string | number>[] {
  return vectors[name]!.cases as Record<string, string | number>[];
}

const c = (n: number | string) => usdCents(Number(n));
const rateOf = (row: Record<string, string | number>) => manaUsdRate(BigInt(row.rate!), Number(row.decimals))!;

describe("rounding matches the pinned upstream vectors (tests/fixtures/shop/rounding-vectors.json)", () => {
  it("chargeForQuote", () => {
    for (const [quoted, charged] of pairs("chargeForQuote")) expect(chargeForQuote(c(quoted)), `${quoted}`).toBe(charged);
    for (const quoted of vectors.chargeForQuote!.refused as number[]) expect(chargeForQuote(c(quoted))).toBeNull();
  });

  it("creditsCeil and creditsFloor", () => {
    for (const [cents, credits] of pairs("creditsCeil")) expect(creditsCeil(c(cents)), `ceil ${cents}`).toBe(credits);
    for (const [cents, credits] of pairs("creditsFloor")) expect(creditsFloor(c(cents)), `floor ${cents}`).toBe(credits);
  });

  it("wholeCreditsFloor", () => {
    for (const [cents, leg] of pairs("wholeCreditsFloor")) expect(wholeCreditsFloor(c(cents)), `leg ${cents}`).toBe(leg);
  });

  it("usdCentsToManaWei", () => {
    for (const row of rows("usdCentsToManaWei")) {
      const got = manaFromUsdCents(c(row.cents!), BigInt(row.rate!), Number(row.decimals), Number(row.bufferBps));
      expect(got, JSON.stringify(row)).toBe(BigInt(row.manaWei!));
    }
    for (const row of vectors.usdCentsToManaWei!.refused as Record<string, string | number>[]) {
      expect(manaFromUsdCents(c(row.cents!), BigInt(row.rate!), 8, 200), JSON.stringify(row)).toBeNull();
    }
  });

  it("capHeadroom", () => {
    for (const row of rows("capHeadroom")) {
      expect(withCapHeadroom(manaWei(String(row.quotedWei)), Number(row.pct))).toBe(BigInt(row.capWei!));
    }
  });

  it("manaForRemainder", () => {
    for (const row of rows("manaForRemainder")) {
      const got = manaForRemainder(c(row.remainder!), c(row.price!), manaWei(String(row.priceWei)));
      expect(got, JSON.stringify(row)).toBe(BigInt(row.wei!));
    }
  });

  it("usdWeiToCents", () => {
    for (const [wei, cents] of vectors.usdWeiToCents!.cases as [string, number][]) {
      expect(centsFromUsdWeiCeil(BigInt(wei)), wei).toBe(cents);
    }
  });

  it("manaWeiToUsdCents", () => {
    for (const row of rows("manaWeiToUsdCents")) {
      expect(manaUsdCentsCeil(manaWei(String(row.manaWei)), rateOf(row)), JSON.stringify(row)).toBe(row.cents);
    }
  });

  it("usdWeiToManaWei", () => {
    for (const row of rows("usdWeiToManaWei")) {
      expect(manaFromUsdWei(BigInt(row.usdWei!), rateOf(row))).toBe(BigInt(row.manaWei!));
    }
  });

  it("discountedUsdCents", () => {
    for (const [cents, ppm, want] of vectors.discountedUsdCents!.cases as [number, number, number][]) {
      expect(discountedCents(c(cents), ppm), `${cents} ${ppm}`).toBe(want);
    }
  });

  it("the rate and credit constructors", () => {
    expect(manaUsdRate(0n, 8), "a non-positive answer is no rate").toBeNull();
    expect(manaUsdRate(1n, 37)).toBeNull();
    expect(centsFromCredits(41)).toBe(410);
  });
});

describe("splitLeg", () => {
  it.each([null, undefined, c(-1), c(0), c(9)])("returns null when the balance %s funds no whole credit", (balance) => {
    expect(splitLeg(balance, c(20))).toBeNull();
  });

  it("uses only whole credits even when the balance equals the unrounded price", () => {
    expect(splitLeg(c(19), c(19))).toBe(c(10));
  });

  it.each([c(20), c(30)])("returns null when whole credits from the balance %s cover the price", (balance) => {
    expect(splitLeg(balance, c(20))).toBeNull();
  });
});

describe("the policy test numbers (tests/shop/policy.rs quotes_come_from_the_offer_and_the_rate_only)", () => {
  const half = manaUsdRate(50_000_000n, 8)!;

  it("a store mint of 2.3 MANA is 115c at $0.50, the emote's 4.02 MANA is 201c", () => {
    expect(manaUsdCentsCeil(manaWei(2_300n * 10n ** 15n), half)).toBe(115);
    expect(manaUsdCentsCeil(manaWei(4_020n * 10n ** 15n), half)).toBe(201);
    expect(manaUsdCentsCeil(manaFromWhole(100), half), "100 MANA at $0.50").toBe(5000);
  });

  it("$1 is 2 MANA at $0.50, a 30% coupon leaves 70c and 1.4 MANA", () => {
    const pegged = manaFromUsdWei(10n ** 18n, half)!;
    expect(pegged).toBe(manaFromWhole(2));
    expect(discountedCents(c(100), 300_000)).toBe(70);
    expect(discountedMana(pegged, 300_000)).toBe(1_400n * 10n ** 15n);
    expect(centsFromUsdWeiCeil(1_234_500_000_000_000_000n), "cents round up").toBe(124);
  });

  it("the group charge sums each line's whole-credit charge: 115 + 201 quoted, 120 + 210 charged", () => {
    expect((chargeForQuote(c(115))! + chargeForQuote(c(201))!) as UsdCents).toBe(330);
  });

  it("316c at $0.50 plus the 2% buffer is 6.4464 MANA", () => {
    expect(manaFromUsdCents(c(316), 50_000_000n, 8, 200)).toBe(6_446_400n * 10n ** 12n);
  });
});

describe("bounds and formatting", () => {
  it("refuses what Rust refuses", () => {
    expect(parseManaWei("-1")).toBeNull();
    expect(parseManaWei("01")).toBe(1n);
    expect(parseManaWei((U256_MAX + 1n).toString())).toBeNull();
    expect(addMana(manaWei(U256_MAX), manaWei(1n))).toBeNull();
    expect(() => usdCents(1.5)).toThrow();
    expect(chargeForQuote(c(Number.MAX_SAFE_INTEGER))).toBeNull();
  });

  it("reads a typed MANA amount as exact wei: positive, at most 18 decimals", () => {
    expect(parseManaInput(" 12.5 ")).toBe(12_500n * 10n ** 15n);
    expect(parseManaInput("1")).toBe(10n ** 18n);
    expect(parseManaInput("0.000000000000000001")).toBe(1n);
    for (const refused of ["", "0", "0.0", "-1", "1.", ".5", "1e3", "1,5", "0.0000000000000000001", "abc"]) {
      expect(parseManaInput(refused), refused).toBeNull();
    }
  });

  it("reads a MANA field on the way to an amount, and says what is wrong instead of guessing another one", () => {
    expect(parseTypedMana("2.")).toBe(2n * 10n ** 18n);
    expect(parseTypedMana(" .5 ")).toBe(5n * 10n ** 17n);
    for (const amount of ["2.", ".5", "2.5", "1000"]) expect(typedManaProblem(amount), amount).toBeUndefined();
    // Nothing is wrong yet with a zero on its way to "0.5".
    for (const started of ["", "0", "0.", ".", "0.0"]) {
      expect(parseTypedMana(started), started).toBeNull();
      expect(typedManaProblem(started), started).toBeUndefined();
    }
    for (const refused of ["1,5", "1.000,50", "1,000", "1 000", "-1", "1e3", "0x1e", "2.5 MANA"]) {
      expect(parseTypedMana(refused), refused).toBeNull();
      expect(typedManaProblem(refused), refused).toBe("Enter a MANA amount, with a point for decimals, such as 2.5.");
    }
    expect(typedManaProblem("1.0000000000000000001")).toBe("MANA has up to 18 decimals.");
    // The most a contract's amount holds, one wei more, and far more.
    const [whole, fraction] = [U256_MAX / 10n ** 18n, String(U256_MAX % 10n ** 18n).padStart(18, "0")];
    expect(parseTypedMana(`${whole}.${fraction}`)).toBe(U256_MAX);
    const oneMore = `${whole}.${String((U256_MAX % 10n ** 18n) + 1n).padStart(18, "0")}`;
    expect(oneMore).toMatch(/\.584007913129639936$/);
    for (const over of [oneMore, `${whole + 1n}`, "9".repeat(80), `${"9".repeat(80)}.5`]) {
      expect(parseTypedMana(over), over).toBeNull();
      expect(typedManaProblem(over), over).toBe("This amount is too large.");
    }
  });

  it("takes an amount back as it is shown, with its thousands commas, and nothing those commas could make another amount", () => {
    const mana = (text: string) => parseManaInput(text);
    for (const [typed, amount] of [
      ["1,234", "1234"],
      [" 1,234.0 ", "1234"],
      ["1,234.5", "1234.5"],
      ["12,345,678.9", "12345678.9"],
      ["500", "500"],
      ["0.5", "0.5"],
      [".5", "0.5"],
    ] as const) {
      expect(parseRetypedMana(typed), typed).toBe(mana(amount));
      expect(retypedManaProblem(typed), typed).toBeUndefined();
    }
    // A bid of 500 and one of 0.5: neither is "0,500" or "0,5", nor are "1,23" and its kind 1,234.
    for (const refused of ["0,500", "00,500", "0,5", "1,23", "12,34", "1,2345", ",1234", "1,234,", "1.234,5", "1,234.5,6"]) {
      expect(parseRetypedMana(refused), refused).toBeNull();
      expect(retypedManaProblem(refused), refused).toBe("Enter a MANA amount, with a point for decimals, such as 2.5.");
    }
    // Entering a price stays strict.
    expect(parseTypedMana("1,234")).toBeNull();
  });

  it("MANA is shown in exact units", () => {
    expect(formatMana(manaWei(2_300n * 10n ** 15n))).toBe("2.3");
    expect(formatMana(manaWei(1n))).toBe("0.000000000000000001");
    expect(formatMana(manaFromWhole(4000), { group: true })).toBe("4,000");
    expect(formatMana(manaWei(6_799_999_999_999_999_999n))).toBe("6.799999999999999999");
    expect(formatUsd(c(12_345))).toBe("$123.45");
  });

  it("shortens a long MANA balance from 10,000, never rounding it up", () => {
    const short = (cents: bigint) => formatManaShort(manaWei(cents * 10n ** 16n));
    expect(short(7_121n)).toBe("71.21");
    expect(short(999_999n)).toBe("9,999.99");
    expect(short(1_000_000n)).toBe("10K");
    expect(short(1_234_567n)).toBe("12.34K");
    expect(short(99_999_999n)).toBe("999.99K");
    expect(short(123_456_767n)).toBe("1.23M");
    expect(short(219_999_999_999n)).toBe("2.19B");
  });

  it("a MANA price shows two decimals at most, rounded up", () => {
    expect(formatManaPrice(manaWei(19_415_859_983_912_573_156n))).toBe("19.42");
    expect(formatManaPrice(manaWei(2_300n * 10n ** 15n))).toBe("2.3");
    expect(formatManaPrice(manaFromWhole(1500))).toBe("1,500");
    expect(formatManaPrice(manaWei(6_799_999_999_999_999_999n))).toBe("6.8");
    expect(formatManaPrice(manaWei(1n)), "a dust amount is never shown as zero").toBe("0.01");
    expect(formatManaPrice(manaWei(0n))).toBe("0");
  });

  it("a card's MANA price shows two decimals at most, rounded up, and an amount under 0.01 by its first two digits", () => {
    expect(formatManaCardPrice(manaWei(1_123_456_789_123_456_789n))).toBe("1.13");
    expect(formatManaCardPrice(manaWei(1_239n * 10n ** 15n))).toBe("1.24");
    expect(formatManaCardPrice(manaFromWhole(1250))).toBe("1,250");
    expect(formatManaCardPrice(manaWei(25n * 10n ** 17n))).toBe("2.5");
    expect(formatManaCardPrice(manaWei(10n ** 16n))).toBe("0.01");
    expect(formatManaCardPrice(manaWei(10n ** 15n))).toBe("0.001");
    expect(formatManaCardPrice(manaWei(1_234_500_000_000_000n))).toBe("0.0013");
    expect(formatManaCardPrice(manaWei(9_999_999_999_999_999n))).toBe("0.01");
    expect(formatManaCardPrice(manaWei(15n))).toBe("0.000000000000000015");
    expect(formatManaCardPrice(manaWei(1n)), "a copy resold for one wei is not shown as 0.01").toBe("0.000000000000000001");
    expect(formatManaCardPrice(manaWei(0n))).toBe("0");
  });
});
