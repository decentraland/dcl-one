import { describe, expect, it } from "vitest";

import { accountLabel, accountName } from "./address";

const ADDRESS = "0x0000000000000000000000000000000000000b0b";
const SHORT = "0x0000…0b0b";
const ASTRONAUT = "\u{1f469}\u200d\u{1f680}";

describe("accountLabel", () => {
  it.each([
    ["a claimed name, as it is", "Ada", "Ada"],
    ["a claimed name that starts as an address does", "0xbad", "0xbad"],
  ])("should say %s", (_what, name, label) => {
    expect(accountLabel(ADDRESS, { name, claimed: true })).toBe(label);
  });

  it.each([
    ["a name nobody claimed", "Ada", "Ada"],
    ["a name with spaces and other scripts", " Café del Mar ", "Café del Mar"],
    ["a name with a number of its own", "Studio #1", "Studio #1"],
    ["an ordinary name that starts with 0x", "0xAlice", "0xAlice"],
    ["an ordinary name that starts with 0x, with dots", "0xAlice...b0b1", "0xAlice...b0b1"],
    ["an emoji of several characters, whole", `Ada ${ASTRONAUT}`, `Ada ${ASTRONAUT}`],
    ["an emoji that asks to be drawn as one", "Ada \u2764\ufe0f", "Ada \u2764\ufe0f"],
    ["a name that brings another account's end", "Ada#1234", "Ada"],
    ["one that brings two", "Ada#1234#aaaa", "Ada"],
    ["one that brings several, apart", "Ada #1234  #aaaa #BBBB ", "Ada"],
    ["one that hides a selector after it", "Ada#1234\ufe0f", "Ada"],
    ["one that hides a joiner inside it", "Ada#12\u200d34", "Ada"],
    ["one that writes it with a wide sign", "Ada\uff031234", "Ada"],
    ["one that writes it with wide letters", "Ada#\uff43\uff44\uff43\uff44", "Ada"],
    ["one with a mark drawn over it", "Ada#cdcd\u0301", "Ada"],
    ["one whose own last letter has a mark", "Ade\u0301#1234", "Ade\u0301"],
    ["one with a sign and fewer digits", "Ada#123", "Ada#123"],
    ["one with what turns the text around", "\u202eadA", "adA"],
  ])("should say %s with the end of the address", (_what, name, own) => {
    expect(accountLabel(ADDRESS, { name, claimed: false })).toBe(`${own}#0b0b`);
    expect(accountLabel(ADDRESS, { name, claimed: null })).toBe(`${own}#0b0b`);
  });

  it.each([
    ["no name", ""],
    ["only characters that draw nothing", "\u200b\u202e\u2066"],
    ["only a selector", "\ufe0f"],
    ["only a blank that counts as a letter", "\u3164"],
    ["only a blank that counts as a symbol", "\u2800"],
    ["only another account's end", "#1234"],
    ["only a selector and another account's end", "\ufe0f#1234\ufe0f"],
    ["a name written as a short address", "0x5a5a…5a5a"],
    ["a name written as a short address with dots", "0x5a5a...5a5a"],
    ["a name written as a short address with another account's end", "0x5a5a…5a5a#1234"],
  ])("should say the short address with %s", (_what, name) => {
    expect(accountLabel(ADDRESS, { name, claimed: false })).toBe(SHORT);
  });

  it("should say the short address with no profile, or a claimed name with nothing to see", () => {
    expect(accountLabel(ADDRESS, null)).toBe(SHORT);
    expect(accountLabel(ADDRESS, { name: "\u200b", claimed: true })).toBe(SHORT);
  });

  // Each ends in what makes a careless pattern try every way to split what comes before.
  it.each([
    ["ends", "#1234 ".repeat(20000), SHORT],
    ["ends, after a letter", `Ada${"#1234 ".repeat(20000)}`, /^Ada#0b0b$/],
    ["ends, before a letter", `Ada${"#1234 ".repeat(20000)}x`, /x#0b0b$/],
    ["hidden characters", `Ada#1234${"\ufe0f".repeat(5000)}!`, /!#0b0b$/],
    ["the dots of an address", `0x${"....".repeat(5000)}z`, /z#0b0b$/],
    ["the dots and digits of an address", `0x${"a.".repeat(5000)}z`, /z#0b0b$/],
    ["the dots and digits of an address, to its end", `0x${"a.".repeat(5000)}`, SHORT],
  ])("should not take long to read a name of thousands of %s", (_what, name, label) => {
    const started = performance.now();
    const said = accountLabel(ADDRESS, { name, claimed: false });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(said).toMatch(label);
  });
});

describe("accountName", () => {
  it("should give an account one tag, however its address is written", () => {
    expect(accountName("0x00000000000000000000000000000000000000Ab", { name: "Ada" }).tag).toBe("#00ab");
  });

  it("should keep the tag apart, for a place that cuts a long name", () => {
    expect(accountName(ADDRESS, { name: "Ada#1234", claimed: false })).toEqual({ name: "Ada", tag: "#0b0b" });
  });
});
