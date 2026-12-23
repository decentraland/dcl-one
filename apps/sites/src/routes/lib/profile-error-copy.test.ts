import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { profileErrorCopy } from "./profile-route";

describe("the profile error screen's copy", () => {
  it("keeps the English title and body of each failure", () => {
    expect(profileErrorCopy("not-found", "0xnope", profileCopy.en.screens)).toEqual({
      title: "Profile not found",
      body: 'The address "0xnope" is not a valid Ethereum address.',
    });
    expect(profileErrorCopy("unavailable", "0xabc", profileCopy.en.screens)).toEqual({
      title: "Profile unavailable",
      body: "We couldn't load this profile right now. Try again in a moment.",
    });
  });

  it("writes them in the copy it is given, naming the address it was given", () => {
    const copy = profileErrorCopy("not-found", "0xnope", profileCopy.ja.screens);
    expect(copy.title).toBe("プロフィールが見つかりません");
    expect(copy.body).toContain("0xnope");
  });
});
