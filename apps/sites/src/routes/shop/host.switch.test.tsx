// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useNavigate } from "react-router";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true, $RefreshSig$: () => (type: unknown) => type, $RefreshReg$: () => {} });
});
const auth = vi.hoisted(() => ({ identity: null as null | { signer: string; expiration: Date; authChain: [] }, finish: null as null | (() => void), disconnect: vi.fn(), openSignIn: vi.fn() }));
vi.mock("@/data/lib/auth/index", () => ({
  useAuth: () => ({ identity: auth.identity, disconnect: auth.disconnect }),
}));
vi.mock("@/features/components/auth/signin-store", () => ({ openSignIn: auth.openSignIn }));

import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";
import { useSitesShopHost } from "./host";

afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  auth.identity = null;
});

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const signedInAs = () => (auth.identity = { signer: ACCOUNT, expiration: new Date(Date.now() + 3_600_000), authChain: [] });

describe("switching accounts in the Shop", () => {
  it("sends the buyer to sign in only once the sign-out (Magic's included) has finished", async () => {
    auth.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => (auth.finish = resolve)));
    const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/items"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => useSitesShopHost(), { wrapper });
    act(() => result.current.onSwitchAccount?.());
    expect(auth.disconnect).toHaveBeenCalledOnce();
    expect(auth.openSignIn).not.toHaveBeenCalled();
    await act(async () => auth.finish!());
    expect(auth.openSignIn).toHaveBeenCalledWith({ redirectTo: "/shop/items" });
  });
});

it("a sign-in comes back to the page it was opened from, or where its opener asks", () => {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/cart"]}>{children}</MemoryRouter>;
  const { result } = renderHook(() => useSitesShopHost(), { wrapper });
  result.current.onSignIn?.();
  result.current.onSignIn?.({ returnTo: "/shop/cart#checkout" });
  expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/cart" }], [{ redirectTo: "/shop/cart#checkout" }]]);
});

describe("signing in while an account is signed in", () => {
  const open = () =>
    renderHook(() => useSitesShopHost(), { wrapper: ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/my-store?tab=items"]}>{children}</MemoryRouter> }).result.current;

  it("ends the sign-in of an email account whose signer isn't here, then opens the login page", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "managed");
    auth.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => (auth.finish = resolve)));
    const host = open();
    act(() => host.onSignIn?.());
    expect(auth.disconnect).toHaveBeenCalledOnce();
    expect(auth.openSignIn).not.toHaveBeenCalled();
    await act(async () => auth.finish!());
    expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/my-store?tab=items" }]]);
  });

  it("comes back to the page it was pressed on, even if the page changes while the sign-in ends", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "managed");
    auth.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => (auth.finish = resolve)));
    const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/cart"]}>{children}</MemoryRouter>;
    const { result } = renderHook(() => ({ host: useSitesShopHost(), go: useNavigate() }), { wrapper });
    act(() => result.current.host.onSignIn?.());
    await act(async () => result.current.go("/shop"));
    await act(async () => auth.finish!());
    expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/cart" }]]);
  });

  it("waits for the same sign-out when it is pressed again, though the account is gone by then", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "managed");
    auth.disconnect.mockImplementationOnce(() => {
      auth.identity = null;
      return new Promise<void>((resolve) => (auth.finish = resolve));
    });
    const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/cart"]}>{children}</MemoryRouter>;
    const { result, rerender } = renderHook(() => useSitesShopHost(), { wrapper });
    act(() => result.current.onSignIn?.());
    rerender();
    expect(result.current.identity).toBeNull();
    act(() => {
      result.current.onSignIn?.();
      result.current.onConnectWallet?.();
      result.current.onSwitchAccount?.();
    });
    expect(auth.disconnect).toHaveBeenCalledOnce();
    expect(auth.openSignIn).not.toHaveBeenCalled();
    await act(async () => auth.finish!());
    expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/cart" }]]);
    // A page that kept the visitor (a draft to save) can send them again.
    act(() => result.current.onSignIn?.());
    expect(auth.openSignIn).toHaveBeenCalledTimes(2);
  });

  it("keeps where its opener asks to come back to", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "managed");
    auth.disconnect.mockResolvedValueOnce(undefined);
    const host = open();
    await act(async () => host.onSignIn?.({ returnTo: "/shop/cart#checkout" }));
    expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/cart#checkout" }]]);
  });

  it("ends the sign-in of an account whose wallet isn't here before it connects another", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "web3");
    auth.disconnect.mockImplementationOnce(() => new Promise<void>((resolve) => (auth.finish = resolve)));
    const host = open();
    expect(host.signerAway?.()).toBe("web3");
    act(() => host.onConnectWallet?.());
    expect(auth.disconnect).toHaveBeenCalledOnce();
    expect(auth.openSignIn).not.toHaveBeenCalled();
    await act(async () => auth.finish!());
    expect(auth.openSignIn.mock.calls).toEqual([[{ redirectTo: "/shop/my-store?tab=items" }]]);
  });

  it("connects a wallet over any other sign-in without ending it", () => {
    open().onConnectWallet?.();
    signedInAs();
    // Nobody recorded how this one came in.
    expect(open().signerAway?.()).toBeNull();
    open().onConnectWallet?.();
    recordSignIn(ACCOUNT, "managed");
    open().onConnectWallet?.();
    expect(auth.disconnect).not.toHaveBeenCalled();
    expect(auth.openSignIn).toHaveBeenCalledTimes(3);
  });

  it("ends one nobody recorded how it came in, which the wallet here only makes look like a wallet's", async () => {
    signedInAs();
    Object.assign(window, { ethereum: { request: vi.fn(async () => []), on: vi.fn(), removeListener: vi.fn() } });
    onTestFinished(() => void Reflect.deleteProperty(window, "ethereum"));
    auth.disconnect.mockResolvedValueOnce(undefined);
    const host = open();
    expect([host.walletKind, host.web3Usable, host.signerAway?.()]).toEqual(["web3", false, null]);
    await act(async () => host.onSignIn?.());
    expect(auth.disconnect).toHaveBeenCalledOnce();
    expect(auth.openSignIn).toHaveBeenCalledOnce();
  });

  it("leaves a sign-in alone while its signer is here, and a wallet's", async () => {
    signedInAs();
    recordSignIn(ACCOUNT, "web3");
    open().onSignIn?.();
    recordSignIn(ACCOUNT, "managed");
    setThirdwebSession({ address: ACCOUNT, token: "example-session-1" });
    open().onSignIn?.();
    expect(auth.disconnect).not.toHaveBeenCalled();
    expect(auth.openSignIn).toHaveBeenCalledTimes(2);
  });
});
