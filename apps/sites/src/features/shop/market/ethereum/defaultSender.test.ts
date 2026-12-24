// @vitest-environment jsdom
// Which of the account's actions the email trading switch holds, read again before each signature.
import { afterEach, describe, expect, it } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { tradingAllowed } from "./defaultSender";

const action = (name: string) => ({ venue: { kind: "action", action: { name, args: {} } } });
const FLAG = "dapps-shop-email-trading";

describe("what the email trading switch holds", () => {
  afterEach(() => primeRemoteFlags(null));

  it.each(["allowSales", "allowRentals", "acceptOffer"])("should send %s only while it is on", (name) => {
    primeRemoteFlags({ [FLAG]: true });
    expect(tradingAllowed(action(name))).toBe(true);
    primeRemoteFlags({ [FLAG]: false });
    expect(tradingAllowed(action(name))).toBe(false);
    primeRemoteFlags({});
    expect(tradingAllowed(action(name))).toBe(false);
  });

  it("should not hold unlist, which sells nothing", () => {
    primeRemoteFlags({ [FLAG]: false });
    expect(tradingAllowed(action("unlist"))).toBe(true);
  });

  it("should sign a listing, for sale or for rent, only while it is on, and an offer either way", () => {
    for (const [on, lists] of [[true, true], [false, false], [undefined, false]] as const) {
      primeRemoteFlags(on === undefined ? {} : { [FLAG]: on });
      expect([tradingAllowed({ kind: "listing" }), tradingAllowed({ kind: "rentalListing" }), tradingAllowed({ kind: "bid" })]).toEqual([lists, lists, true]);
    }
  });

  it("should not hold a purchase", () => {
    primeRemoteFlags({ [FLAG]: false });
    expect(tradingAllowed({ venue: { kind: "trade" } })).toBe(true);
  });
});
