// @vitest-environment jsdom
import { dehydrate, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import { communityDirectoryQuery } from "@/data/lib/community/queries";
import CommunityDirectoryRoute, { clientLoader, type loader } from "./places_.communities";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

vi.mock("@/features/components/chrome/SitesLayout", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/core/lib/telemetry/page-view", () => ({ usePageView: vi.fn() }));

const community = (name: string, membersCount: number) => ({
  id: name.toLowerCase(),
  name,
  membersCount,
  description: "",
  privacy: "public",
});

function page(results: ReturnType<typeof community>[], total = results.length) {
  return Response.json({ data: { results, total } });
}

function show(loaderData: Awaited<ReturnType<typeof loader>> | null) {
  const client = new QueryClient(QUERY_CLIENT_CONFIG);
  const router = createMemoryRouter(
    [{ id: "directory", path: "/places/communities", Component: CommunityDirectoryRoute as never }],
    { initialEntries: ["/places/communities"], hydrationData: { loaderData: { directory: loaderData } } },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("when a visitor opens the community directory", () => {
  it("should hydrate the two pages in member order, keeping each community once", async () => {
    const first = Array.from({ length: 100 }, (_, index) => community(`Club${index}`, index));
    const fetch = vi.fn().mockResolvedValueOnce(page(first, 102)).mockResolvedValueOnce(page([first[0]!, community("Music", 200)]));
    vi.stubGlobal("fetch", fetch);
    const server = new QueryClient(QUERY_CLIENT_CONFIG);
    await server.fetchQuery(communityDirectoryQuery(""));
    show({ dehydratedState: dehydrate(server) });
    server.clear();

    const cards = within(screen.getByRole("list", { name: "Communities" })).getAllByRole("listitem");
    expect(cards).toHaveLength(101);
    expect(within(cards[0]!).getByRole("link", { name: /Music/ }).getAttribute("href")).toBe("/social/communities/music");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new URL(fetch.mock.calls[1]![0]).searchParams.get("offset")).toBe("100");
  });

  it.each([
    ["every community there is, past the 200 it lists", 345, "345 communities"],
    ["one community", 1, "1 community"],
    ["nothing for none", 0, ""],
  ])("should announce %s", async (_what, total, status) => {
    const rows = Array.from({ length: Math.min(total, 200) }, (_, index) => community(`Club${index}`, index));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return page(rows.slice(offset, offset + 100), total);
    }));
    const server = new QueryClient(QUERY_CLIENT_CONFIG);
    await server.fetchQuery(communityDirectoryQuery(""));
    show({ dehydratedState: dehydrate(server) });
    server.clear();
    expect(screen.getByRole("status").textContent).toBe(status);
    expect(document.querySelectorAll('ul[aria-label="Communities"] > li')).toHaveLength(rows.length);
  });

  it("should search the public directory and restore it on clear", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn().mockResolvedValueOnce(page([community("Music", 42)])).mockImplementation(async () => page([]));
    vi.stubGlobal("fetch", fetch);
    show(await clientLoader());
    await screen.findByRole("link", { name: /Music/ });

    await user.type(screen.getByLabelText("Search communities"), " Dance ");
    await screen.findByText("No communities found.");
    const url = new URL(fetch.mock.calls.at(-1)![0]);
    expect(url.pathname).toBe("/social-api/v1/communities");
    expect(url.searchParams.get("search")).toBe("Dance");
    expect(url.searchParams.has("onlyMemberOf")).toBe(false);

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    await screen.findByRole("link", { name: /Music/ });
  });

  it("should let the visitor retry a failed read", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(page([community("Art", 2)])));
    show(await clientLoader());
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByRole("link", { name: /Art/ });
  });
});
