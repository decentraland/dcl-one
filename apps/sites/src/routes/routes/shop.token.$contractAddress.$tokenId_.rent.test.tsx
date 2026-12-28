// @vitest-environment node
// The route imports its server loader, which a browser environment refuses: a DOM is set up for the render alone.
import "@testing-library/jest-dom/vitest";
import { builtinEnvironments } from "vitest/runtime";
import { act, cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { useState, type ReactNode } from "react";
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
vi.mock("@/features/shop/market/MarketplaceGate", () => ({ MarketplaceGate: ({ children }: { children: ReactNode }) => <>{children}</> }));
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
});

const LAND = "0xF87E31492Faf9A91B02Ee0dEAAd50d51d56D5d4d";
const rent = (contractAddress: string, tokenId: string) => `/shop/token/${contractAddress}/${tokenId}/rent`;

it("starts another LAND's rental on a page of its own, and keeps the page while the LAND stays the same", async () => {
  const router = createMemoryRouter([{ path: "/shop/token/:contractAddress/:tokenId/rent", Component: ShopTokenRentRoute }], { initialEntries: [rent(LAND, "1")] });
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
