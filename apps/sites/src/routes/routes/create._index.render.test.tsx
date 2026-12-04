// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import layout from "@/features/components/chrome/SitesLayout.module.css";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  }),
);

const landing = vi.hoisted(() => vi.fn((_props: { sid?: string; userId?: string }) => <h1>Create landing</h1>));
vi.mock("@/features/create-landing/CreateLanding", () => ({ default: landing }));
vi.mock("@/data/lib/shop/marketplace-access", () => ({ useMarketplaceHere: () => false }));
vi.mock("@/features/creators/components/SubNav", () => ({ SubNav: () => null }));
vi.mock("@/data/lib/creators/idle", () => ({ afterLoadIdle: (callback: () => void) => (callback(), () => {}) }));

import CreateRoute from "./create._index";

afterEach(() => {
  cleanup();
  for (const script of document.querySelectorAll("script[data-intercom]")) script.remove();
  landing.mockClear();
});

function renderCreate(routeData: { sid?: string } | null) {
  const router = createMemoryRouter(
    [
      {
        id: "root",
        path: "/",
        loader: () => ({ sid: "root-sid", analyticsUserId: "0xabc", intercomAppId: "app-example123" }),
        Component: Outlet,
        HydrateFallback: () => null,
        children: [
          {
            path: "create",
            loader: () => routeData,
            Component: () => <CreateRoute loaderData={routeData as never} params={{}} matches={[] as never} />,
          },
        ],
      },
    ],
    { initialEntries: ["/create"] },
  );
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it("hands the hero the root's session after a client navigation, whose clientLoader carries no sid", async () => {
  renderCreate(null);
  await waitFor(() => expect(landing).toHaveBeenCalled());
  expect(landing.mock.lastCall?.[0]).toMatchObject({ sid: "root-sid", userId: "0xabc" });
});

it("keeps the route's own session on a server render", async () => {
  renderCreate({ sid: "route-sid" });
  await waitFor(() => expect(landing).toHaveBeenCalled());
  expect(landing.mock.lastCall?.[0]).toMatchObject({ sid: "route-sid" });
});

it("shows the Sites top bar", async () => {
  renderCreate(null);
  const banner = within(await screen.findByRole("banner", { name: "Decentraland" }));
  expect(banner.getByRole("button", { name: "Open menu" })).toBeTruthy();
  expect(banner.queryByRole("button", { name: "Toggle navigation menu" })).toBeNull();
});

it("floats the top bar over the landing's hero", async () => {
  renderCreate(null);
  await screen.findByRole("heading", { name: "Create landing" });
  expect(document.querySelector("[data-site-layout]")?.classList.contains(layout.overlay)).toBe(true);
});

it("renders the site footer", async () => {
  renderCreate(null);
  expect(await screen.findByRole("contentinfo")).toBeTruthy();
});

it("loads the help chat launcher once the page is idle, also after a client navigation", async () => {
  renderCreate(null);
  await waitFor(() =>
    expect([...document.querySelectorAll<HTMLScriptElement>("script[data-intercom]")].map((script) => script.dataset.intercom)).toEqual(["app-example123"]),
  );
});
