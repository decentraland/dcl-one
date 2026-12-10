// @vitest-environment jsdom
import { act, createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAMPAIGN_KEYS } from "@shop/discovery/campaign";
import { resetShopQueries } from "@shop/discovery/queryCache";

import { defaultShopSeo, type ShopPageData } from "@/data/lib/shop/pages";
import { campaignFixture } from "@/features/shop/discovery/fixtures";

import ShopLayout from "../../routes/shop";
import { ShopPage } from "../page";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  });
});

vi.mock("@/data/lib/auth/index", () => ({ useAuth: () => ({ identity: null, disconnect: async () => {} }) }));
vi.mock("@/features/components/chrome/SitesTopBar", () => ({ default: () => null }));

const TAB = '[data-accent="campaign"]';

function Page() {
  return (
    <ShopPage>
      <p>Item</p>
    </ShopPage>
  );
}

function shopDocument(data: ShopPageData) {
  const router = createMemoryRouter(
    [{ path: "/shop", Component: ShopLayout, children: [{ id: "shopPage", path: "item", Component: Page, loader: () => data }] }],
    { initialEntries: ["/shop/item"], hydrationData: { loaderData: { shopPage: data } } },
  );
  return createElement(RouterProvider, { router });
}

beforeEach(() => {
  resetShopQueries();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("when a Shop document with a campaign hydrates", () => {
  it("should keep the campaign tab the server drew, without a recoverable error", async () => {
    const data: ShopPageData = { page: "overview", seo: defaultShopSeo("overview"), queries: [[CAMPAIGN_KEYS.active, campaignFixture(), Date.now()]] };
    const container = document.createElement("div");
    container.innerHTML = renderToString(shopDocument(data));
    expect(container.querySelector(TAB)?.textContent).toContain("JollyDays");

    // The browser starts from an empty cache and its own copy of the loader's answer.
    resetShopQueries();
    document.body.appendChild(container);
    const errors: unknown[] = [];
    const root = await act(async () => hydrateRoot(container, shopDocument(structuredClone(data)), { onRecoverableError: (error) => errors.push(error) }));
    try {
      expect(errors).toEqual([]);
      expect(container.querySelector(TAB)?.textContent).toContain("JollyDays");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
