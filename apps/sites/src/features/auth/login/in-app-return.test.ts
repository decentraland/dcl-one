// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { beginInAppReturn, claimInAppReturn, tokenFromAuthResult } from "./in-app-return";

afterEach(() => sessionStorage.clear());

describe("the in-app wallet's return", () => {
  it("finishes only the return of the sign-in this tab started, once", () => {
    expect(claimInAppReturn("0123456789abcdef0123456789abcdef")).toBe(false);
    expect(claimInAppReturn(null)).toBe(false);

    const state = beginInAppReturn();
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(claimInAppReturn(state)).toBe(true);
    expect(claimInAppReturn(state)).toBe(false);
  });

  it("uses the pending sign-in up on a return that does not match it", () => {
    const state = beginInAppReturn();
    expect(claimInAppReturn("other")).toBe(false);
    expect(claimInAppReturn(state)).toBe(false);

    beginInAppReturn();
    expect(claimInAppReturn(null)).toBe(false);
  });

  it("gives each sign-in its own state", () => {
    expect(beginInAppReturn()).not.toBe(beginInAppReturn());
  });
});

describe("the token an authResult carries", () => {
  it.each([
    [{ storedToken: { cookieString: "a.b.c", jwtToken: "other" }, token: "other" }, "a.b.c"],
    [{ storedToken: { jwtToken: "a.b.c" } }, "a.b.c"],
    [{ token: "tok-1" }, "tok-1"],
    [{ cookieString: "tok-2" }, "tok-2"],
  ])("reads %j", (authResult, token) => {
    expect(tokenFromAuthResult(JSON.stringify(authResult))).toBe(token);
  });

  it.each([
    ["text that is not JSON", "tok-1"],
    ["a bare string", JSON.stringify("tok-1")],
    ["null", "null"],
    ["a list", JSON.stringify([{ token: "tok-1" }])],
    ["no token", JSON.stringify({ walletAddress: "0x0" })],
    ["an empty token", JSON.stringify({ token: "" })],
    ["a token that is not text", JSON.stringify({ token: { toString: "x" } })],
    ["a numeric token", JSON.stringify({ token: 1 })],
    ["a token with a space", JSON.stringify({ token: "a b" })],
    ["a token with a line break", JSON.stringify({ token: "a\nb" })],
    ["an oversized token", JSON.stringify({ token: "a".repeat(4097) })],
    ["a stored token that is not an object", JSON.stringify({ storedToken: "a.b.c" })],
  ])("refuses %s", (_, raw) => {
    expect(tokenFromAuthResult(raw)).toBeNull();
  });
});
