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

import { endMagicSession, magicAccountState, magicSessionMark, markMagicSession, requireMagicAccount } from "./magic-session";
import { WalletError } from "./wallet";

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

describe("what Magic says of an account's login", () => {
  const ACCOUNT = `0x${"ab".repeat(20)}`;
  const OTHER = `0x${"cd".repeat(20)}`;
  /** A Magic whose login and accounts answer as given; a function rejects or answers when read. */
  const magic = (loggedIn: unknown, accounts: unknown) => ({
    user: { isLoggedIn: async () => (typeof loggedIn === "function" ? loggedIn() : loggedIn) as boolean },
    rpcProvider: { request: vi.fn(async () => (typeof accounts === "function" ? accounts() : accounts)) },
  });

  it.each<[string, unknown, unknown]>([
    ["it is the account, in any case", true, [ACCOUNT.toUpperCase().replace("0X", "0x")]],
    ["it is the account under a login answer that isn't a boolean", "yes", [ACCOUNT]],
  ])("should be current when %s", async (_, loggedIn, accounts) => {
    await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT)).resolves.toBe("current");
    await expect(requireMagicAccount(magic(loggedIn, accounts), ACCOUNT)).resolves.toBeUndefined();
  });

  it.each<[string, unknown, unknown]>([
    ["Magic is logged out", false, [ACCOUNT]],
    ["Magic holds no account", true, []],
    ["Magic holds another address", true, [OTHER]],
  ])("should be ended when %s", async (_, loggedIn, accounts) => {
    await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT)).resolves.toBe("ended");
  });

  it.each<[string, unknown, unknown]>([
    ["the accounts are no list", true, null],
    ["the first account is no address", true, ["not-an-address"]],
    ["the first account is no string", true, [123]],
    ["the login answer is neither yes nor no", null, [ACCOUNT]],
    ["another address comes under a login answer that isn't a boolean", "yes", [OTHER]],
  ])("should be unknown, not ended, when %s", async (_, loggedIn, accounts) => {
    await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT)).resolves.toBe("unknown");
  });

  describe("when only a login answer of exactly true proves it", () => {
    it.each<[string, unknown]>([
      ["a string", "yes"],
      ["a number", 1],
      ["an object", {}],
    ])("should be unknown under a login answer that is %s, asking Magic for no accounts", async (_, loggedIn) => {
      const login = magic(loggedIn, [ACCOUNT]);
      await expect(magicAccountState(login, ACCOUNT, { literal: true })).resolves.toBe("unknown");
      expect(login.rpcProvider.request).not.toHaveBeenCalled();
    });

    it("should be current when the login answer is true and the account is the one logged in", async () => {
      await expect(magicAccountState(magic(true, [ACCOUNT]), ACCOUNT, { literal: true })).resolves.toBe("current");
    });

    it.each<[string, unknown, unknown]>([
      ["Magic is logged out", false, [ACCOUNT]],
      ["Magic holds no account", true, []],
      ["Magic holds another address", true, [OTHER]],
    ])("should still be ended when %s", async (_, loggedIn, accounts) => {
      await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT, { literal: true })).resolves.toBe("ended");
    });
  });

  it("should throw what a failed read threw, whatever its code", async () => {
    const refused = new WalletError("refused", 4100);
    await expect(magicAccountState(magic(true, () => Promise.reject(refused)), ACCOUNT)).rejects.toBe(refused);
    const down = new Error("down");
    await expect(magicAccountState(magic(() => Promise.reject(down), [ACCOUNT]), ACCOUNT)).rejects.toBe(down);
  });

  it("should keep requiring the account with the same refusal for every answer but current", async () => {
    for (const [loggedIn, accounts] of [[false, [ACCOUNT]], [true, []], [true, [OTHER]], [true, null], [true, ["not-an-address"]], [null, [ACCOUNT]]] as const) {
      await expect(requireMagicAccount(magic(loggedIn, accounts), ACCOUNT)).rejects.toMatchObject({ code: 4100 });
    }
    const login = magic(false, [ACCOUNT]);
    await requireMagicAccount(login, ACCOUNT).catch(() => undefined);
    expect(login.rpcProvider.request).not.toHaveBeenCalled();
  });
});
