// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress, toHex } from "viem";
import { ChromeAuthContext, SitesLocaleContext, type ChromeAuth } from "@dcl/one-ui";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { forgetSignIn, recordSignIn } from "@/data/lib/auth/signin-kind";
import { setIdentity } from "@/data/lib/auth/session";
import ChromeNavBridge from "./ChromeNavBridge";
import SitesTopBar from "./SitesTopBar";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

// The top bar on an Account page: what each press tells the Account pages' reporters.
const { callBalance, report } = vi.hoisted(() => ({
  callBalance: vi.fn(),
  report: { opened: vi.fn(), option: vi.fn(), balance: vi.fn(), signIn: vi.fn(), signOutThen: vi.fn() },
}));
vi.mock("@/data/lib/shop/checkout/chain/rpc", async (original) => ({
  ...(await original<typeof import("@/data/lib/shop/checkout/chain/rpc")>()),
  shopChainReader: () => ({ call: callBalance }),
}));
vi.mock("../../account/accountEvents", () => ({
  reportMenuOpened: report.opened,
  reportMenuOptionClicked: report.option,
  reportMenuBalanceClicked: report.balance,
  reportMenuSignIn: report.signIn,
  reportMenuSignOutThen: report.signOutThen,
}));
vi.mock("../../shop/detail/lib/pickRenderer", () => ({ pickRenderer: () => ({ renderer: "full", reason: "connection-ok" }) }));

const ACCOUNT = `0x${"ab".repeat(20)}`;
const signedOut: ChromeAuth = { signedIn: false, account: "", mana: "", name: "", committee: false };

function show(auth: ChromeAuth) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/account/wallets"]}>
        <ChromeAuthContext.Provider value={auth}>
          <SitesLocaleContext.Provider value={{ locale: "en", onSelect: () => {} }}>
            <ChromeNavBridge>
              <SitesTopBar active="" />
            </ChromeNavBridge>
          </SitesLocaleContext.Provider>
        </ChromeAuthContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  primeRemoteFlags({});
  window.matchMedia = vi.fn().mockImplementation((query) => ({ matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => {
  cleanup();
  setIdentity(null);
  primeRemoteFlags(null);
  forgetSignIn();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("when a signed-in member uses the top bar's account menu", () => {
  const logout = vi.fn();

  beforeEach(() => {
    show({ ...signedOut, signedIn: true, account: ACCOUNT, name: "Ada", onSignOut: logout });
    expect(report.opened).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Account: Ada" }));
  });

  it("should report the opening once", () => {
    expect(report.opened).toHaveBeenCalledOnce();
  });

  it.each([
    ["View Profile", "profile", "/profile"],
    ["My Assets", "my_assets", "/shop/my-items"],
    ["Account Settings", "account", "/account"],
    ["Shop Authorizations", "marketplace_authorizations", "/shop/settings"],
  ])("should report the %s link as %s, with no wallet in its path", (label, option, url) => {
    fireEvent.click(screen.getByRole("link", { name: label }));
    expect(report.option.mock.calls).toEqual([[option, url]]);
  });

  it("should hand Logout to the reporter, which signs out", () => {
    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(logout).not.toHaveBeenCalled();
    expect(report.signOutThen).toHaveBeenCalledOnce();
    report.signOutThen.mock.calls[0]![0]();
    expect(logout).toHaveBeenCalledOnce();
  });
});

describe("when a signed-out visitor presses the top bar's Sign in", () => {
  it("should report it and still open the sign-in", () => {
    const onSignIn = vi.fn();
    show({ ...signedOut, onSignIn });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(report.signIn).toHaveBeenCalledOnce();
    expect(onSignIn).toHaveBeenCalledOnce();
  });
});

describe("when a member whose wallet is in the browser presses a MANA balance", () => {
  it("should report the balance's network", async () => {
    vi.stubGlobal("ethereum", {
      on: () => {},
      removeListener: () => {},
      request: async ({ method }: { method: string }) => (method === "eth_accounts" ? [getAddress(ACCOUNT)] : "0x1"),
    });
    setIdentity({ signer: ACCOUNT, ephemeral: { address: ACCOUNT, privateKey: "0x00" }, expiration: new Date(Date.now() + 60_000).toISOString(), authChain: [] });
    recordSignIn(ACCOUNT, "web3");
    callBalance.mockImplementation(async () => toHex(10n ** 18n, { size: 32 }));
    show({ ...signedOut, signedIn: true, account: ACCOUNT, name: "Ada" });
    const balance = await screen.findByTestId("navbar-mana-polygon");
    balance.addEventListener("click", (event) => event.preventDefault());
    await act(async () => {
      fireEvent.click(balance);
    });
    expect(report.balance.mock.calls).toEqual([["polygon"]]);
  });
});
