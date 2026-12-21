// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({ key: "pk_example123", logout: vi.fn(async () => true), created: vi.fn() }));
vi.mock("./magic-config", () => ({ magicApiKey: () => sdk.key }));
vi.mock("magic-sdk", () => ({
  Magic: class {
    user = { logout: sdk.logout };
    constructor(key: string) {
      sdk.created(key);
    }
  },
}));
vi.mock("@magic-ext/oauth2", () => ({ OAuthExtension: class {} }));

import { endMagicSession, magicSessionMark, markMagicSession } from "./magic-session";

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.clearAllMocks();
  sdk.key = "pk_example123";
});

describe("ending Magic's session on sign-out", () => {
  it("logs out of Magic after a sign-in through it, once", async () => {
    markMagicSession();
    await endMagicSession();
    expect(sdk.created).toHaveBeenCalledWith("pk_example123");
    expect(sdk.logout).toHaveBeenCalledOnce();
    await endMagicSession();
    expect(sdk.logout).toHaveBeenCalledOnce();
  });

  it("never loads Magic for a reader who signed in with a wallet", async () => {
    await endMagicSession();
    expect(sdk.created).not.toHaveBeenCalled();
  });

  it("tries again on the next sign-out when Magic could not be reached", async () => {
    markMagicSession();
    const mark = magicSessionMark();
    sdk.logout.mockRejectedValueOnce(new Error("offline"));
    await expect(endMagicSession()).resolves.toBeUndefined();
    expect(magicSessionMark()).toBe(mark);
    await endMagicSession();
    expect(sdk.logout).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem("dcl:auth:magic-session")).toBeNull();
  });
});

describe("the mark of a sign-in through Magic", () => {
  it("is new for each sign-in, the same account's included, and gone once Magic logs out", async () => {
    markMagicSession();
    const first = magicSessionMark();
    expect(first).toMatch(/./);
    markMagicSession();
    expect(magicSessionMark()).not.toBe(first);
    await endMagicSession();
    expect(magicSessionMark()).toBeNull();
  });
});
