// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createBrowserRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true, $RefreshSig$: () => (type: unknown) => type, $RefreshReg$: () => {} });
});
vi.mock("@/data/lib/auth/use-profile-name", () => ({ useProfileIdentity: () => ({ name: "", avatarUrl: "" }) }));

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { reviewAttempt } from "@shop/model/review";
import { clearIdentity, setBrowserWalletIdentity, setIdentity } from "@/data/lib/auth/session";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { storeShared } from "@/data/lib/auth/single-sign-on";
import type { AuthIdentity } from "@/data/lib/auth/types";
import ChromeAuthBridge from "@/features/components/chrome/ChromeAuthBridge";
import { createManaListing } from "@/features/shop/market/lib/trades";
import { useSitesShopHost } from "./host";

const SIGNED_IN = `0x${"ab".repeat(20)}`;
const OTHER = `0x${"cd".repeat(20)}`;
const ITEM = "/shop/item?x=1#offers";

const identity = (signer: string): AuthIdentity => ({
  signer,
  expiration: new Date(Date.now() + 3_600_000).toISOString(),
  ephemeral: { address: signer, privateKey: `0x${"12".repeat(32)}`, publicKey: `0x${"34".repeat(65)}` },
  authChain: [{ type: "SIGNER", payload: signer, signature: "" }],
});

let host: ShopWalletHost;
function ShopPage() {
  host = useSitesShopHost();
  return <h1>Item</h1>;
}

describe("the web Shop's browser wallet, once it is on another account without saying so", () => {
  const asked: string[] = [];
  let selected: string;
  let client: QueryClient;
  let router: ReturnType<typeof createBrowserRouter>;
  let previous: string;

  /** Opens the Shop signed in as SIGNED_IN, with the wallet on it too; from there on it moves with no event. */
  async function open() {
    router = createBrowserRouter([
      {
        id: "root",
        element: <ChromeAuthBridge><Outlet /></ChromeAuthBridge>,
        children: [
          { path: "/shop/item", element: <ShopPage /> },
          { path: "/auth/login", element: <h1>Sign in</h1> },
        ],
      },
    ]);
    render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
    await screen.findByRole("heading", { name: "Item" });
    await act(async () => {});
  }
  const sign = () => host.provider!()!.request({ method: "eth_signTypedData_v4", params: [SIGNED_IN, "{}"] });

  beforeEach(() => {
    previous = window.location.href;
    window.history.replaceState(null, "", ITEM);
    selected = SIGNED_IN;
    asked.length = 0;
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("ethereum", {
      request: async ({ method }: { method: string }) => {
        if (method === "eth_accounts") return [selected];
        asked.push(method);
        return "0x51";
      },
      on: () => {},
      removeListener: () => {},
    });
    clearIdentity();
  });

  afterEach(() => {
    cleanup();
    router.dispose();
    client.clear();
    clearIdentity();
    localStorage.clear();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", previous);
  });

  it("signs for the signed-in account while the wallet stays on it", async () => {
    setBrowserWalletIdentity(identity(SIGNED_IN), "injected");
    await open();
    await expect(sign()).resolves.toBe("0x51");
    expect(asked).toEqual(["eth_signTypedData_v4"]);
    expect(screen.getByRole("heading", { name: "Item" })).toBeInTheDocument();
  });

  it("asks the wallet nothing and opens the sign-in for its account, to come back to the same page", async () => {
    setBrowserWalletIdentity(identity(SIGNED_IN), "injected");
    await open();
    selected = OTHER;
    await act(async () => {
      await expect(sign()).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    });
    await screen.findByRole("heading", { name: "Sign in" });
    const query = new URLSearchParams(window.location.search);
    expect(query.get("redirectTo")).toBe(ITEM);
    expect(query.get("walletSwitch")).toBe("1");
    expect(asked).toEqual([]);
  });

  // Most writes read the wallet's account themselves and stop there, before asking for the signature that would be checked.
  it("opens the sign-in when a listing's own read of the account finds the other one, with nothing signed", async () => {
    setBrowserWalletIdentity(identity(SIGNED_IN), "injected");
    await open();
    selected = OTHER;
    const nft = { contractAddress: `0x${"11".repeat(20)}`, tokenId: "1", chainId: 137 as const };
    await act(async () => {
      await expect(
        createManaListing({ provider: host.provider!()!, review: reviewAttempt(), account: SIGNED_IN, nft, priceWei: 1n, expiresAtMs: Date.now() + 86_400_000 }),
      ).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    });
    await screen.findByRole("heading", { name: "Sign in" });
    expect(new URLSearchParams(window.location.search).get("redirectTo")).toBe(ITEM);
    expect(asked).toEqual([]);
  });

  it("asks the wallet nothing and loads the page again as its account when that one signed in here before", async () => {
    setBrowserWalletIdentity(identity(SIGNED_IN), "injected");
    storeShared(identity(OTHER));
    await open();
    const reload = vi.fn();
    const { pathname, search, hash } = window.location;
    vi.stubGlobal("location", { pathname, search, hash, reload });
    selected = OTHER;
    await act(async () => {
      await expect(sign()).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    });
    expect(reload).toHaveBeenCalledOnce();
    expect(document.cookie).toContain(OTHER);
    expect(asked).toEqual([]);
  });

  it("asks the wallet nothing and stays on the page when the sign-in wasn't made with it (WalletConnect)", async () => {
    recordSignIn(SIGNED_IN, "web3");
    setIdentity(identity(SIGNED_IN));
    await open();
    selected = OTHER;
    await act(async () => {
      await expect(sign()).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    });
    expect(screen.getByRole("heading", { name: "Item" })).toBeInTheDocument();
    expect(host.identity?.signer).toBe(SIGNED_IN);
    expect(asked).toEqual([]);
  });
});
