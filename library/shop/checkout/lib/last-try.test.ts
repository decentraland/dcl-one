import { describe, expect, it } from "vitest";

import { answersWarning, lastTryText } from "./last-try";

describe("the warning of an earlier try", () => {
  it.each([
    [{ other: false, pays: true }, undefined],
    [{ other: true, pays: true }, "exact" as const],
    [{ other: true }, "any" as const],
    [{ other: false, pays: true }, "any" as const],
  ])("never names a wallet to an email account, which pays no fee: %j", (exit, mana) => {
    expect(lastTryText(exit, { mana, byEmail: true })).not.toMatch(/wallet|network fee/);
  });

  it("says that one with no limit may allow it all again, also after it is turned off", () => {
    const said = "We couldn't confirm your last try. It may still go through and allow all your MANA again, even if you turn that off later. Wait a few minutes before you try again.";
    expect(lastTryText({ other: false, pays: false }, { mana: "any", byEmail: true })).toBe(said);
    expect(lastTryText({ other: false, pays: true }, { mana: "any", byEmail: false })).toBe(`${said} If it's pending in your wallet, cancel it there first. If your last try also goes through, you may pay the network fee twice.`);
  });

  it("is answered only by a press made once it could be read", () => {
    expect(answersWarning(1_000, 1_499)).toBe(false);
    expect(answersWarning(1_000, 1_500)).toBe(true);
  });
});
