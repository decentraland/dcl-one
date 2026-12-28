import { describe, expect, it } from "vitest";

import { manaFromWhole } from "@shop/model/money";
import { aroundMana, farBelow, LAND_SALES_READ, landPriceKeys, middlePrice } from "./land-price";

const sales = (...whole: number[]) => whole.map((n) => manaFromWhole(n));
const same = (n: number, times: number) => Array.from({ length: times }, () => n);

describe("the usual price of LAND", () => {
  it("is the middle of the latest sales, whatever their order, so one odd sale doesn't move it", () => {
    expect(middlePrice(sales(431_000, ...same(1_900, 9), ...same(2_100, 9), 1))).toBe(manaFromWhole(2_000));
    expect(middlePrice(sales(431_000, ...same(2_000, 19)))).toBe(manaFromWhole(2_000));
  });

  it("is unknown with fewer sales than it reads", () => {
    expect(middlePrice(sales(...same(2_000, LAND_SALES_READ - 1)))).toBeNull();
    expect(middlePrice([])).toBeNull();
  });

  it("calls a price far below it only under half, counting an Estate's parcels", () => {
    const usual = manaFromWhole(2_000);
    expect(farBelow(manaFromWhole(1_000), usual, 1)).toBeNull();
    expect(farBelow(manaFromWhole(1_000) - 1n, usual, 1)).toBe(usual);
    expect(farBelow(manaFromWhole(3_999), usual, 4)).toBe(manaFromWhole(8_000));
    expect(farBelow(manaFromWhole(4_000), usual, 4)).toBeNull();
  });

  it("is said to two figures", () => {
    expect([1_948, 2_000, 12_345, 6.54].map((n) => aroundMana(((BigInt(Math.round(n * 100)) * 10n ** 16n) as never)))).toEqual(["1,900", "2,000", "12,000", "6.5"]);
  });

  it("is kept apart for each network's LAND contract", () => {
    expect(landPriceKeys.recent("0xa")).not.toEqual(landPriceKeys.recent("0xb"));
  });
});
