import { describe, expect, it } from "vitest";

import { answersWarning, lastTryText } from "./last-try";

describe("the warning of an earlier try", () => {
  it.each([
    [{ other: false, pays: true }, undefined],
    [{ other: true, pays: true }, "exact" as const],
    [{ other: true }, "any" as const],
  ])("never names a wallet to an email account, which pays no fee: %j", (exit, mana) => {
    expect(lastTryText(exit, { mana, byEmail: true })).not.toMatch(/wallet|network fee/);
  });

  it("is answered only by a press made once it could be read", () => {
    expect(answersWarning(1_000, 1_499)).toBe(false);
    expect(answersWarning(1_000, 1_500)).toBe(true);
  });
});
