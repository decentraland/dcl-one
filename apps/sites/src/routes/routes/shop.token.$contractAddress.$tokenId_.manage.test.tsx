// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { LAND_NETWORKS } from "@shop/land/contracts";

import ShopTokenManageRoute from "./shop.token.$contractAddress.$tokenId_.manage";

vi.hoisted(() => Object.assign(window, { __vite_plugin_react_preamble_installed__: true, $RefreshReg$: () => {}, $RefreshSig$: () => (type: unknown) => type }));

afterEach(cleanup);

const { land, estate, nameRegistrar } = LAND_NETWORKS[1]!;
const COLLECTION = "0x00000000000000000000000000000000000000c0";

const CASES = [
  ["a parcel", land, "", "#manage"],
  ["an Estate, with what its address carries", estate, "?from=builder", "#manage"],
  ["a parcel, its address in capitals", `0x${land.slice(2).toUpperCase()}`, "", "#manage"],
  ["a NAME", nameRegistrar, "?from=builder", ""],
  ["a wearable", COLLECTION, "", ""],
] as const;

it.each(CASES)("sends %s to its own page, in place of this address", async (_, contract, search, hash) => {
  const router = createMemoryRouter(
    [
      { path: "/shop/token/:contractAddress/:tokenId/manage", Component: ShopTokenManageRoute },
      { path: "/shop/token/:contractAddress/:tokenId", Component: () => <p>its own page</p> },
    ],
    { initialEntries: ["/shop/my-items", `/shop/token/${contract}/7/manage${search}`], initialIndex: 1 },
  );
  const view = render(<RouterProvider router={router} />);
  expect(await view.findByText("its own page")).toBeInTheDocument();
  expect(router.state.location).toMatchObject({ pathname: `/shop/token/${contract}/7`, search, hash });
  expect(router.state.historyAction).toBe("REPLACE");
});
