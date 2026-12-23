// @vitest-environment jsdom
// Which wallet may pay on Ethereum for an email account, from the two switches and this browser's sign-ins.
import "../../test-setup";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { REMOTE_FLAG } from "@shop/discovery/lib/rolloutFlags";
import { evmAddress } from "@shop/model/address";
import { magicSessionMark, markMagicSession } from "@/data/lib/auth/magic-session";
import { forgetSignIn, recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";
import { fixtureHost, type SessionKind } from "../../discovery/fixtures";
import { ethereumWalletNow, holdWallet, sameEthereumWallet, useEthereumByEmail, walletHeld } from "./capability";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const OTHER = `0x${"b2".repeat(20)}`;
const KEY = "pk_example_magic";

const flags = (email: boolean, magic: boolean) => primeRemoteFlags({ [`dapps-${REMOTE_FLAG.ethereumByEmail}`]: email, [`dapps-${REMOTE_FLAG.ethereumByMagic}`]: magic });

describe("the Ethereum capability of an email account", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv("MAGIC_API_KEY", KEY);
  });
  afterEach(() => {
    localStorage.clear();
    vi.unstubAllEnvs();
  });

  /** A Magic sign-in of `account` on this browser, as the login leaves it. */
  const magicSignIn = (account = ACCOUNT) => {
    recordSignIn(account, "managed");
    markMagicSession();
  };

  describe("when the account signed in through thirdweb", () => {
    beforeEach(() => {
      recordSignIn(ACCOUNT, "managed");
      setThirdwebSession({ token: "token-for-the-test-1234", address: ACCOUNT });
    });

    it("should be thirdweb with the parent switch alone", () => {
      flags(true, false);
      expect(ethereumWalletNow(ACCOUNT)).toEqual({ kind: "thirdweb", session: expect.any(String) });
    });

    it("should be none with the parent switch off, even with Magic's on", () => {
      flags(false, true);
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
    });

    it("should still be thirdweb when Magic's marker is here too", () => {
      markMagicSession();
      flags(true, true);
      expect(ethereumWalletNow(ACCOUNT)?.kind).toBe("thirdweb");
    });

    it("should be none for another account", () => {
      flags(true, true);
      expect(ethereumWalletNow(OTHER)).toBeNull();
    });
  });

  describe("when the account signed in through Magic", () => {
    beforeEach(() => magicSignIn());

    it("should be another wallet once the account signs in through Magic again, with the same key", () => {
      flags(true, true);
      const before = ethereumWalletNow(ACCOUNT);
      markMagicSession();
      const after = ethereumWalletNow(ACCOUNT);
      expect(after).toMatchObject({ kind: "magic", key: KEY });
      expect(sameEthereumWallet(before, after)).toBe(false);
    });

    it("should be Magic, with this page's key, only with both switches on", () => {
      flags(true, true);
      expect(ethereumWalletNow(ACCOUNT)).toEqual({ kind: "magic", key: KEY, mark: magicSessionMark() });
      flags(true, false);
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
      flags(false, true);
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
      primeRemoteFlags({});
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
    });

    it("should be none for another account, whose sign-in this browser didn't record", () => {
      flags(true, true);
      expect(ethereumWalletNow(OTHER)).toBeNull();
    });

    it("should be none without Magic's marker, or without a key", () => {
      flags(true, true);
      localStorage.removeItem("dcl:auth:magic-session");
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
      markMagicSession();
      vi.stubEnv("MAGIC_API_KEY", "");
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
    });

    it("should be none when the recorded sign-in is a browser wallet's", () => {
      flags(true, true);
      forgetSignIn();
      recordSignIn(ACCOUNT, "web3");
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
    });

    it("should be none while this browser holds another account's thirdweb session", () => {
      flags(true, true);
      setThirdwebSession({ token: "someone-else", address: OTHER });
      expect(ethereumWalletNow(ACCOUNT)).toBeNull();
    });
  });

  describe("when a screen asks", () => {
    const shown = (session: SessionKind) =>
      renderHook(() => useEthereumByEmail(), {
        wrapper: ({ children }: { children: ReactNode }) => <ShopWalletProvider host={fixtureHost(session, evmAddress(ACCOUNT))}>{children}</ShopWalletProvider>,
      }).result.current;

    it("should show the Ethereum payment to a Magic account only with both switches on", () => {
      magicSignIn();
      flags(true, true);
      expect(shown("web2")).toBe(true);
      flags(true, false);
      expect(shown("web2")).toBe(false);
      flags(false, true);
      expect(shown("web2")).toBe(false);
    });

    it("should show it to a thirdweb account with the parent switch alone", () => {
      recordSignIn(ACCOUNT, "managed");
      setThirdwebSession({ token: "token-for-the-test-1234", address: ACCOUNT });
      flags(true, false);
      expect(shown("web2")).toBe(true);
    });

    it("should never show it to a browser wallet, nor signed out", () => {
      magicSignIn();
      flags(true, true);
      expect(shown("web3")).toBe(false);
      expect(shown("signedOut")).toBe(false);
    });
  });

  describe("when two wallets are compared", () => {
    it("should tell a new Magic sign-in of the same account and key from the one before, as the signer does", () => {
      expect(sameEthereumWallet({ kind: "magic", key: KEY, mark: "1" }, { kind: "magic", key: KEY, mark: "2" })).toBe(false);
    });

    it("should be the same only for the same kind and sign-in", () => {
      expect(sameEthereumWallet({ kind: "magic", key: KEY, mark: "1" }, { kind: "magic", key: KEY, mark: "1" })).toBe(true);
      expect(sameEthereumWallet({ kind: "magic", key: KEY, mark: "1" }, { kind: "magic", key: "pk_example_other", mark: "1" })).toBe(false);
      expect(sameEthereumWallet({ kind: "thirdweb", session: "1" }, { kind: "thirdweb", session: "1" })).toBe(true);
      expect(sameEthereumWallet({ kind: "thirdweb", session: "1" }, { kind: "thirdweb", session: "2" })).toBe(false);
      expect(sameEthereumWallet({ kind: "thirdweb", session: "1" }, { kind: "magic", key: KEY, mark: "1" })).toBe(false);
      expect(sameEthereumWallet({ kind: "magic", key: KEY, mark: "1" }, null)).toBe(false);
      expect(sameEthereumWallet(null, null)).toBe(false);
    });
  });

  describe("when a confirmed operation is held to the account's wallet", () => {
    /** A confirmed operation of the account, as the confirmation points hold it. */
    const confirmed = () => ({ account: ACCOUNT });

    it("should hold while the account's thirdweb session stays the one it confirmed with, and not once it signs in again", () => {
      recordSignIn(ACCOUNT, "managed");
      setThirdwebSession({ token: "token-for-the-test-1234", address: ACCOUNT });
      flags(true, false);
      const held = confirmed();
      holdWallet(held, ethereumWalletNow(ACCOUNT));
      expect(walletHeld(held, ACCOUNT)).toBe(true);
      setThirdwebSession({ token: "token-for-the-test-5678", address: ACCOUNT });
      expect(walletHeld(held, ACCOUNT)).toBe(false);
    });

    it("should not hold once the account signs in through Magic again, with the same key", () => {
      magicSignIn();
      flags(true, true);
      const held = confirmed();
      holdWallet(held, ethereumWalletNow(ACCOUNT));
      expect(walletHeld(held, ACCOUNT)).toBe(true);
      markMagicSession();
      expect(walletHeld(held, ACCOUNT)).toBe(false);
    });

    it("should hold to the wallet read on the press, not to the one there when it was confirmed", () => {
      magicSignIn();
      flags(true, true);
      const pressed = ethereumWalletNow(ACCOUNT);
      markMagicSession();
      const held = confirmed();
      holdWallet(held, pressed);
      expect(walletHeld(held, ACCOUNT)).toBe(false);
    });

    it("should not hold once a switch it needs is off", () => {
      magicSignIn();
      flags(true, true);
      const held = confirmed();
      holdWallet(held, ethereumWalletNow(ACCOUNT));
      flags(true, false);
      expect(walletHeld(held, ACCOUNT)).toBe(false);
    });

    it("should hold for its own account only", () => {
      recordSignIn(ACCOUNT, "managed");
      setThirdwebSession({ token: "token-for-the-test-1234", address: ACCOUNT });
      flags(true, false);
      const held = confirmed();
      holdWallet(held, ethereumWalletNow(ACCOUNT));
      expect(walletHeld(held, OTHER)).toBe(false);
    });

    it("should hold nothing that wasn't held, nor what was held with no wallet here, even once one signs in", () => {
      flags(true, true);
      expect(walletHeld(confirmed(), ACCOUNT)).toBe(false);
      const none = confirmed();
      holdWallet(none, ethereumWalletNow(ACCOUNT));
      magicSignIn();
      expect(walletHeld(none, ACCOUNT)).toBe(false);
    });
  });
});
