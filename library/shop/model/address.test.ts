import { describe, expect, it } from "vitest";

import { accountLabel } from "./address";

const ADDRESS = "0x0000000000000000000000000000000000000b0b";
const SHORT = "0x0000…0b0b";

describe("accountLabel", () => {
  it.each([
    ["a claimed name, as it is", { name: "Ada", claimed: true }, "Ada"],
    ["a name nobody claimed, with the end of the address", { name: "Ada", claimed: false }, "Ada#0b0b"],
    ["a name nobody could check, the same", { name: "Ada", claimed: null }, "Ada#0b0b"],
    ["a name that brings another account's end, with its own", { name: "Ada#1234", claimed: false }, "Ada#0b0b"],
    ["a name with spaces and other scripts, whole", { name: " Café del Mar ", claimed: false }, "Café del Mar#0b0b"],
  ])("should say %s", (_what, profile, label) => {
    expect(accountLabel(ADDRESS, profile)).toBe(label);
  });

  it.each([
    ["no profile", null],
    ["no name", { name: "", claimed: false }],
    ["only characters that draw nothing", { name: "\u200b\u202e\u2066", claimed: false }],
    ["only another account's end", { name: "#1234", claimed: false }],
    ["a name written as an address", { name: "0x5a5a…5a5a", claimed: false }],
  ])("should say the short address with %s", (_what, profile) => {
    expect(accountLabel(ADDRESS, profile)).toBe(SHORT);
  });

  it("should leave out the characters that turn the text around", () => {
    expect(accountLabel(ADDRESS, { name: "\u202eadA", claimed: false })).toBe("adA#0b0b");
  });
});
