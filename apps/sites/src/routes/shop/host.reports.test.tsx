// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true, $RefreshSig$: () => (type: unknown) => type, $RefreshReg$: () => {} });
});
const ACCOUNT = `0x${"ab".repeat(20)}`;
const auth = vi.hoisted(() => ({ identity: null as null | { signer: string; expiration: Date; authChain: [] }, disconnect: vi.fn(), openSignIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/data/lib/auth/index", () => ({ useAuth: () => ({ identity: auth.identity, disconnect: auth.disconnect }) }));
vi.mock("@/features/components/auth/signin-store", () => ({ openSignIn: auth.openSignIn }));
vi.mock("@/features/components/chrome/SitesTopBar", () => ({ default: (props: { onSignOut?: () => void }) => <button onClick={props.onSignOut}>Logout</button> }));
vi.mock("./frames/ShopCreditsChip", () => ({ default: () => null }));
vi.mock("@/features/shop/checkout/services", async (original) => ({ ...(await original<object>()), useShopServices: () => ({ reader: {} }) }));
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => ({ session: { kind: "web3" }, account: ACCOUNT, host: {} }) }));
vi.mock("@dcl/one-ui", async (original) => ({ ...(await original<object>()), useChromeAuth: () => ({ onSignOut: auth.signOut }) }));

import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { resetShopIdentityForTests } from "@/features/shop/market/lib/funnelEvents";
import { ShopTopBar, useShopAccountReports, useSitesShopHost } from "./host";

/** Answers the page's session lookup as `user`, and collects what leaves for Segment. */
function collect(user: () => string | null): Array<Record<string, any>> {
  const calls: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (String(url) === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example", ...(user() ? { userId: user() } : {}) }));
    calls.push(JSON.parse(String(init?.body)));
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return calls;
}

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/shop/items"]}>{children}</MemoryRouter>;
const signedInAs = () => (auth.identity = { signer: ACCOUNT, expiration: new Date(Date.now() + 3_600_000), authChain: [] });
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

beforeEach(() => {
  window.history.replaceState(null, "", "/shop/items");
  Object.assign(window, { __DCL_PUBLIC__: { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" } });
  resetShopIdentityForTests();
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  auth.identity = null;
});

describe("when a visitor signs in from the web Shop", () => {
  const open = () =>
    renderHook(
      () => {
        const host = useSitesShopHost();
        useShopAccountReports(host);
        return host;
      },
      { wrapper },
    );

  it("should identify the account and send Connect Wallet and Shop Signed In once each on the return, and nothing more afterwards", async () => {
    const calls = collect(() => auth.identity?.signer ?? null);
    const first = open();
    act(() => first.result.current.onSignIn?.());
    expect(auth.openSignIn).toHaveBeenCalledOnce();
    first.unmount();
    await settle();
    expect(calls).toEqual([]);
    signedInAs();
    recordSignIn(ACCOUNT, "web3");
    const back = open();
    await waitFor(() => expect(calls.map((c) => c.event ?? c.type)).toEqual(["identify", "Connect Wallet", "Shop Signed In"]));
    expect(calls[0]).toMatchObject({ type: "identify", writeKey: "shop-key-example", userId: ACCOUNT, traits: { sign_in_method: "wallet" } });
    expect(calls[1]).toMatchObject({ type: "track", writeKey: "shop-key-example", userId: ACCOUNT, properties: { is_signed_in: true } });
    expect(calls[2]).toMatchObject({ type: "track", writeKey: "shop-key-example", userId: ACCOUNT, properties: { method: "wallet", is_new_user: true, is_signed_in: true } });
    expect(JSON.stringify([calls[0]!.traits, calls[1]!.properties, calls[2]!.properties])).not.toContain(ACCOUNT);
    back.rerender();
    back.unmount();
    open();
    await settle();
    expect(calls).toHaveLength(3);
  });

  it("should identify an account that was already signed in and send Connect Wallet, and no Shop Signed In", async () => {
    const calls = collect(() => ACCOUNT);
    signedInAs();
    open();
    await waitFor(() => expect(calls).toHaveLength(2));
    await settle();
    expect(calls.map((c) => c.event ?? c.type)).toEqual(["identify", "Connect Wallet"]);
  });
});

describe("when the account logs out from the web Shop's top bar", () => {
  it("should send Shop Signed Out and the old Marketplace's sign-out once each, with the account, and then sign out", async () => {
    const calls = collect(() => ACCOUNT);
    render(<ShopTopBar />, { wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(auth.signOut).not.toHaveBeenCalled();
    await waitFor(() => expect(auth.signOut).toHaveBeenCalledOnce());
    expect(calls.map((c) => c.event)).toEqual(["Shop Signed Out", "Unified Dropdown Menu Sign Out"]);
    expect(calls[0]).toMatchObject({ type: "track", event: "Shop Signed Out", writeKey: "shop-key-example", userId: ACCOUNT, properties: { is_signed_in: true } });
  });
});
