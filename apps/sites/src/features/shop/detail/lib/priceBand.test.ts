import { describe, expect, it } from "vitest";
import { creditsPriceBand, manaPriceBand } from "@shop/discovery/priceBand";
import { WEI_PER_MANA } from "@shop/model/money";

describe("MANA price bands", () => {
  it.each([
    [0n, "cheaper"],
    [10n * WEI_PER_MANA - 1n, "cheaper"],
    [10n * WEI_PER_MANA, "normal"],
    [50n * WEI_PER_MANA, "normal"],
    [100n * WEI_PER_MANA, "normal"],
    [100n * WEI_PER_MANA + 1n, "expensive"],
    [101n * WEI_PER_MANA, "expensive"],
  ] as const)("classifies exact wei %s as %s", (price, expected) => {
    expect(manaPriceBand(price.toString())).toBe(expected);
  });

  it.each([null, undefined, "", "bad", "1.5", "-1", -1n, 10, (1n << 256n).toString()])(
    "does not classify a missing or invalid price: %s",
    (price) => expect(manaPriceBand(price)).toBeNull(),
  );
});

describe("credit price bands", () => {
  it.each([[0, "cheaper"], [9, "cheaper"], [10, "normal"], [50, "normal"], [100, "normal"], [101, "expensive"]] as const)(
    "classifies %s credits as %s", (price, expected) => expect(creditsPriceBand(price)).toBe(expected),
  );
  it.each([null, undefined, "10", -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "does not classify invalid credits: %s", (price) => expect(creditsPriceBand(price)).toBeNull(),
  );
});
