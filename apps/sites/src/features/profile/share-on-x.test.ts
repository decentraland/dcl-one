import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { shareOnXHref } from "./ProfileReferralsScreen";

const INVITE = "https://example.org/?referrer=0xabc";

describe("shareOnXHref", () => {
  it("prefills the English post by default", () => {
    const url = new URL(shareOnXHref(INVITE));
    expect(url.searchParams.get("text")).toBe(profileCopy.en.referrals.shareText);
    expect(url.searchParams.get("url")).toBe(INVITE);
  });

  it("prefills the post it is given, encoded", () => {
    const url = new URL(shareOnXHref(INVITE, profileCopy.ja.referrals.shareText));
    expect(url.searchParams.get("text")).toBe(profileCopy.ja.referrals.shareText);
    expect(url.searchParams.get("url")).toBe(INVITE);
  });
});
