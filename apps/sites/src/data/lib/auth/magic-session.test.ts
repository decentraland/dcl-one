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

  it("should be current when it is the account, in any case", async () => {
    const login = () => magic(true, [ACCOUNT.toUpperCase().replace("0X", "0x")]);
    await expect(magicAccountState(login(), ACCOUNT)).resolves.toBe("current");
    await expect(requireMagicAccount(login(), ACCOUNT)).resolves.toBeUndefined();
  });

  it.each<[string, unknown, unknown]>([
    ["Magic is logged out", false, [ACCOUNT]],
    ["Magic holds no account", true, []],
  ])("should be ended when %s", async (_, loggedIn, accounts) => {
    await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT)).resolves.toBe("ended");
  });

  it("should be another, not ended, when Magic holds another address, in any case", async () => {
    await expect(magicAccountState(magic(true, [OTHER]), ACCOUNT)).resolves.toBe("another");
    await expect(magicAccountState(magic(true, [OTHER.toUpperCase().replace("0X", "0x")]), ACCOUNT)).resolves.toBe("another");
  });

  it.each<[string, unknown, unknown]>([
    ["the accounts are no list", true, null],
    ["the first account is no address", true, ["not-an-address"]],
    ["the first account is no string", true, [123]],
    ["the login answer is neither yes nor no", null, [ACCOUNT]],
  ])("should be unknown, not ended, when %s", async (_, loggedIn, accounts) => {
    await expect(magicAccountState(magic(loggedIn, accounts), ACCOUNT)).resolves.toBe("unknown");
  });

  // Every caller signs on the answer, so only a login answer of exactly `true` proves the login.
  it.each<[string, unknown]>([
    ["a string", "yes"],
    ["a number", 1],
    ["an object", {}],
  ])("should be unknown under a login answer that is %s, asking Magic for no accounts", async (_, loggedIn) => {
    const login = magic(loggedIn, [ACCOUNT]);
    await expect(magicAccountState(login, ACCOUNT)).resolves.toBe("unknown");
    expect(login.rpcProvider.request).not.toHaveBeenCalled();
  });

  it("should throw what a failed read threw, whatever its code", async () => {
    const refused = new WalletError("refused", 4100);
    await expect(magicAccountState(magic(true, () => Promise.reject(refused)), ACCOUNT)).rejects.toBe(refused);
    const down = new Error("down");
    await expect(magicAccountState(magic(() => Promise.reject(down), [ACCOUNT]), ACCOUNT)).rejects.toBe(down);
  });

  it.each<[string, unknown, unknown]>([
    ["Magic is logged out", false, [ACCOUNT]],
    ["Magic holds no account", true, []],
    ["Magic holds another address", true, [OTHER]],
    ["the accounts are no list", true, null],
    ["the first account is no address", true, ["not-an-address"]],
    ["the login answer is neither yes nor no", null, [ACCOUNT]],
    ["the login answer is truthy but not true", "yes", [ACCOUNT]],
  ])("should refuse to require the account with the same refusal when %s", async (_, loggedIn, accounts) => {
    await expect(requireMagicAccount(magic(loggedIn, accounts), ACCOUNT)).rejects.toMatchObject({ code: 4100 });
  });

  it("should ask Magic for no accounts once it answered that it is logged out", async () => {
    const login = magic(false, [ACCOUNT]);
    await requireMagicAccount(login, ACCOUNT).catch(() => undefined);
    expect(login.rpcProvider.request).not.toHaveBeenCalled();
  });
});
