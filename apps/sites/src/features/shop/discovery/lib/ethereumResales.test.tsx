// @vitest-environment jsdom
import "../../test-setup";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { primeRemoteFlags, REMOTE_FLAG, useRemoteFlag } from "@dcl/one-ui/apps/shop/remote-flags";
import { marketplaceOn } from "../../market/testing-flags";
import { ShopHarness, type SessionKind } from "../fixtures";
import { useEthereumResaleAccess, useNameResaleAccess } from "./ethereumResales";

// The account's wallet is here: only the switch is left to know.
vi.mock("../../market/ethereum/capability", () => ({ useEthereumByEmail: () => useRemoteFlag(REMOTE_FLAG.ethereumByEmail) }));

beforeEach(() => {
  // The switches don't answer until a test says so.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
});
afterEach(() => {
  primeRemoteFlags(null);
  vi.unstubAllGlobals();
});

function access(session: SessionKind, manaHeld: boolean | null = false, offered = true, use = useEthereumResaleAccess) {
  onTestFinished(marketplaceOn(offered));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ShopHarness path="*" entry="/shop/items" session={session} remoteFlags={null}>
      <ShopManaHeldContext.Provider value={manaHeld}>{children}</ShopManaHeldContext.Provider>
    </ShopHarness>
  );
  return renderHook(() => use(), { wrapper }).result;
}

describe("who sees what is resold on Ethereum", () => {
  it.each([
    [true, "on"],
    [false, "off"],
  ])("should not be known for an email account with no MANA until the switches are read: %s", (on, then) => {
    const now = access("web2");
    expect(now.current).toBe("pending");
    act(() => primeRemoteFlags({ [`dapps-${REMOTE_FLAG.ethereumByEmail}`]: on }));
    expect(now.current).toBe(then);
  });

  it.each([
    [true, "on"],
    [false, "off"],
  ])("should show NAMEs to an email account only where it pays on Ethereum, whatever MANA it holds: %s", (on, then) => {
    const now = [access("web2", false, true, useNameResaleAccess), access("web2", true, true, useNameResaleAccess)];
    expect(now.map((it) => it.current)).toEqual(["pending", "pending"]);
    act(() => primeRemoteFlags({ [`dapps-${REMOTE_FLAG.ethereumByEmail}`]: on }));
    expect(now.map((it) => it.current)).toEqual([then, then]);
    expect([access("web3", false, true, useNameResaleAccess).current, access("signedOut", false, true, useNameResaleAccess).current]).toEqual(["on", "on"]);
  });

  it("should not wait for them with a web3 wallet, signed out, or with MANA", () => {
    expect([access("web3").current, access("signedOut").current, access("web2", true).current]).toEqual(["on", "on", "on"]);
    // Nor to know that nobody does, where the host has no Marketplace.
    expect([access("web3", false, false).current, access("signedOut", false, false).current]).toEqual(["off", "off"]);
  });
});
