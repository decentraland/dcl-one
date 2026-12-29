// @vitest-environment node
// The route imports its server loader, which a browser environment refuses: a DOM is set up for the render alone.
import "@testing-library/jest-dom/vitest";
import { builtinEnvironments } from "vitest/runtime";
import { cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { LAND_NETWORKS } from "@shop/land/contracts";

import ShopTokenManageRoute from "./shop.token.$contractAddress.$tokenId_.manage";

vi.mock("@/features/shop/land/ManageAsset", () => ({ default: () => <p>manage</p> }));
// A visitor the gate turns away: where another token leads doesn't depend on who asks.
const gate = vi.hoisted(() => ({ open: true }));
vi.mock("@/features/shop/market/MarketplaceGate", () => ({ MarketplaceGate: ({ children }: { children: ReactNode }) => (gate.open ? <>{children}</> : <p>closed</p>) }));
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
  gate.open = true;
});

const { land, estate, nameRegistrar } = LAND_NETWORKS[1]!;
const COLLECTION = "0x00000000000000000000000000000000000000c0";

function open(contractAddress: string) {
  const router = createMemoryRouter(
    [
      { path: "/shop/token/:contractAddress/:tokenId/manage", Component: ShopTokenManageRoute },
      { path: "/shop/token/:contractAddress/:tokenId", Component: () => <p>its own page</p> },
    ],
    { initialEntries: ["/shop/my-items", `/shop/token/${contractAddress}/7/manage`], initialIndex: 1 },
  );
  return { router, view: render(<RouterProvider router={router} />) };
}

it.each([
  ["a NAME", nameRegistrar, true],
  ["a NAME, for someone who can't manage LAND here", nameRegistrar, false],
  ["a wearable", COLLECTION, true],
])("sends %s to its own page, in place of this address", async (_, contract, lets) => {
  gate.open = lets;
  const { router, view } = open(contract);
  expect(await view.findByText("its own page")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe(`/shop/token/${contract}/7`);
  expect(router.state.historyAction).toBe("REPLACE");
});

it.each([
  ["a parcel", land],
  ["an Estate", estate],
  ["a parcel, its address in capitals", `0x${land.slice(2).toUpperCase()}`],
])("manages %s here", async (_, contract) => {
  const { router, view } = open(contract);
  expect(await view.findByText("manage")).toBeInTheDocument();
  expect(router.state.location.pathname).toBe(`/shop/token/${contract}/7/manage`);
});
