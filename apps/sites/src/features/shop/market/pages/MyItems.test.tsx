// @vitest-environment jsdom
import "../../test-setup";

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ShopHarness, fixtureHost } from "../../discovery/fixtures";
import MyItems from "./MyItems";

const asked = vi.hoisted(() => [] as Record<string, unknown>[]);
vi.mock("@/data/lib/auth/shop-client", () => ({
  sitesShopClient: () => ({ market: { nfts: async (query: Record<string, unknown>) => (asked.push(query), { data: [], total: 0 }) } }),
}));

beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
});
afterEach(() => vi.unstubAllGlobals());

function Address() {
  return <output data-testid="address">{useLocation().search}</output>;
}

const open = (search: string) =>
  render(
    <ShopHarness path="/shop/my-items" entry={`/shop/my-items${search}`} session="web3" host={fixtureHost("web3")}>
      {/* A client of its own: a list another test read is asked for again. */}
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MyItems />
      </QueryClientProvider>
      <Address />
    </ShopHarness>,
  );
const sidebar = () => screen.findByTestId("my-items-sidebar");
const last = () => asked.at(-1)!;

it("should ask the server for the wearables of the network picked, and keep it in the address", async () => {
  open("?section=wearables&page=3");
  const filters = within(await sidebar());
  await waitFor(() => expect(asked.length).toBeGreaterThan(0));
  expect(last().network).toBeUndefined();
  fireEvent.click(filters.getByRole("button", { name: /Advanced filters/i }));
  fireEvent.click(filters.getByRole("radio", { name: "Ethereum" }));
  await waitFor(() => expect(last()).toMatchObject({ category: "wearable", network: "ETHEREUM", skip: 0 }));
  expect(screen.getByTestId("address")).toHaveTextContent("network=ethereum");
  expect(screen.getByTestId("address")).not.toHaveTextContent("page=");
  fireEvent.click(filters.getByRole("radio", { name: "Polygon" }));
  await waitFor(() => expect(last().network).toBe("MATIC"));
  fireEvent.click(filters.getByRole("radio", { name: "All Networks" }));
  await waitFor(() => expect(screen.getByTestId("address")).not.toHaveTextContent("network="));
});

it("should open on the network the address asks for", async () => {
  open("?section=wearables&network=ethereum&status=on_sale");
  expect(await within(await sidebar()).findByRole("radio", { name: "Ethereum" })).toBeChecked();
  await waitFor(() => expect(last().network).toBe("ETHEREUM"));
});

it.each(["emotes", "names"])("should not offer it for %s, all on one network", async (section) => {
  open(`?section=${section}&network=ethereum`);
  await waitFor(() => expect(asked.length).toBeGreaterThan(0));
  expect(last().network).toBeUndefined();
  expect(within(await sidebar()).queryByText(/Advanced filters/i)).toBeNull();
});

it("should leave the network picked for wearables behind on the way to emotes", async () => {
  open("?section=wearables&network=ethereum&sort=name");
  const filters = within(await sidebar());
  await waitFor(() => expect(last()).toMatchObject({ category: "wearable", network: "ETHEREUM" }));
  fireEvent.click(filters.getByRole("button", { name: /^Emotes/ }));
  await waitFor(() => expect(last().category).toBe("emote"));
  expect(last().network).toBeUndefined();
  expect(screen.queryByRole("button", { name: /Ethereum/ })).toBeNull();
  expect(screen.getByTestId("address")).not.toHaveTextContent("network=");
});
