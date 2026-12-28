// @vitest-environment node
// The route imports its server loader, which a browser environment refuses: a DOM is set up for the render alone.
import "@testing-library/jest-dom/vitest";
import { builtinEnvironments } from "vitest/runtime";
import { act, cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import ShopTokenRentRoute from "./shop.token.$contractAddress.$tokenId_.rent";

// The page under test is the route's own: what it renders inside is replaced by a page that counts its mounts and keeps a
// choice of its own, as the rental page keeps the period and price picked for one LAND.
const mounts: string[] = [];
vi.mock("@/features/shop/land/RentPage", () => ({
  default: function Page() {
    const [picked] = useState(() => {
      mounts.push(`page ${mounts.length + 1}`);
      return `page ${mounts.length}`;
    });
    return <p data-testid="picked">{picked}</p>;
  },
}));
// The gate is the real one. What it reads is stubbed: the remote flags (null until they answer), whether the account can
// send on Ethereum, the Marketplace's answer for an audience (`web3` stands for the session's own, `everyone` follows the
// flags), and an email account's session.
const flags = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    state: { known: true as boolean, sends: false, web3: "on" as "on" | "off" },
    set(next: Partial<{ known: boolean; sends: boolean; web3: "on" | "off" }>) {
      flags.state = { ...flags.state, ...next };
      listeners.forEach((l) => l());
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
});
const useFlags = () => useSyncExternalStore(flags.subscribe, () => flags.state);
vi.mock("@dcl/one-ui/apps/shop/remote-flags", async (original) => ({ ...(await original<object>()), useRemoteFlagState: () => (useFlags().known ? true : null) }));
vi.mock("@/features/shop/market/ethereum/capability", async (original) => ({ ...(await original<object>()), useEthereumByEmail: () => useFlags().sends }));
vi.mock("@/features/shop/market/emailTrading", async (original) => ({ ...(await original<object>()), useEmailTrading: () => "off" }));
vi.mock("@dcl/one-ui/apps/shop/capabilities", () => ({
  useMarketplaceAccess: (audience: string) => {
    const state = useFlags();
    if (audience === "web3") return state.web3;
    return state.known ? "on" : "pending";
  },
}));
const WALLET = { account: "0x0000000000000000000000000000000000000a11", session: { kind: "web2" } };
vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...(await original<object>()), useShopWallet: () => WALLET }));
vi.mock("../shop/page", () => ({ ShopPage: ({ children }: { children: ReactNode }) => <>{children}</>, shopClientLoader: vi.fn(), shopHeaders: vi.fn(), shopMeta: () => vi.fn() }));
vi.mock("../shop/loader.server", () => ({ shopLoader: vi.fn() }));

let dom: Awaited<ReturnType<typeof builtinEnvironments.jsdom.setup>>;
beforeAll(async () => {
  dom = await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: "https://example.org/shop" } });
});
afterAll(async () => {
  await dom.teardown(globalThis);
});
afterEach(() => {
  cleanup();
  mounts.length = 0;
  flags.set({ known: true, sends: false, web3: "on" });
});

const LAND = "0xF87E31492Faf9A91B02Ee0dEAAd50d51d56D5d4d";
const rent = (contractAddress: string, tokenId: string) => `/shop/token/${contractAddress}/${tokenId}/rent`;

const routes = [
  { path: "/shop/token/:contractAddress/:tokenId/rent", Component: ShopTokenRentRoute },
  { path: "*", Component: () => <p>elsewhere</p> },
];

it("waits for the remote flags before sending an email account that can rent on Ethereum anywhere, then shows the page", async () => {
  // A reload: the flags haven't answered, and until they do the account can't be told to send on Ethereum.
  flags.set({ known: false, sends: false, web3: "off" });
  const router = createMemoryRouter(routes, { initialEntries: [rent(LAND, "1")] });
  const view = render(<RouterProvider router={router} />);
  await act(async () => {});
  expect(view.queryByText("elsewhere")).toBeNull();
  expect(router.state.location.pathname).toBe(rent(LAND, "1"));
  act(() => flags.set({ known: true, sends: true }));
  expect(await view.findByTestId("picked")).toHaveTextContent("page 1");
  expect(router.state.location.pathname).toBe(rent(LAND, "1"));
});

it("sends an email account that can't send on Ethereum away from the rent page", async () => {
  flags.set({ known: true, sends: false, web3: "off" });
  const router = createMemoryRouter(routes, { initialEntries: [rent(LAND, "1")] });
  const view = render(<RouterProvider router={router} />);
  expect(await view.findByText("elsewhere")).toBeInTheDocument();
  expect(view.queryByTestId("picked")).toBeNull();
});

it("starts another LAND's rental on a page of its own, and keeps the page while the LAND stays the same", async () => {
  const router = createMemoryRouter(routes, { initialEntries: [rent(LAND, "1")] });
  const view = render(<RouterProvider router={router} />);
  expect(await view.findByTestId("picked")).toHaveTextContent("page 1");
  // The same LAND, its address in another case: the same page, with what was picked on it.
  await act(() => router.navigate(rent(LAND.toLowerCase(), "1")));
  expect(view.getByTestId("picked")).toHaveTextContent("page 1");
  // Another LAND: nothing picked for the first carries over.
  await act(() => router.navigate(rent(LAND, "2")));
  expect(view.getByTestId("picked")).toHaveTextContent("page 2");
  expect(mounts).toEqual(["page 1", "page 2"]);
});
