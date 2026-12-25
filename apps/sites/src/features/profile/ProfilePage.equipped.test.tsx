// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider, useParams } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});
const net = vi.hoisted(() => ({ getJSON: vi.fn() }));
const auth = vi.hoisted(() => ({ state: { identity: null as unknown, isConnected: false, address: null as string | null } }));
vi.mock("@/data/lib/catalyst/client", async (original) => ({
  ...(await original<typeof import("@/data/lib/catalyst/client")>()),
  getJSON: net.getJSON,
}));
vi.mock("@/data/lib/catalyst/marketplace/credit-quotes", () => ({
  tryQuoteCreditItems: async (refs: unknown[]) => refs.map(() => null),
}));
vi.mock("@/data/lib/profile/flags", async (original) => ({
  ...(await original<typeof import("@/data/lib/profile/flags")>()),
  fetchProfileFlags: async () => ({ referral: false }),
}));
vi.mock("@/data/lib/catalyst/social/badges", () => ({ fetchUserBadges: async () => [] }));
vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/data/lib/auth/index", () => ({ useAuth: () => auth.state }));
vi.mock("./ProfileMemberActions", () => ({ ProfileMemberActions: () => null }));
vi.mock("./ProfileOwnerActions", () => ({
  ProfileFriendsCount: () => null,
  ProfileInviteFriends: () => null,
  ProfileShareOwn: () => null,
}));
vi.mock("../shop/detail/components/AvatarStage", () => ({ default: () => null }));

import { ProfilePage } from "./ProfilePage";

const OWNER = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const VISITOR = "0x1111111111111111111111111111111111111111";

/** A Polygon item, whose URN names its contract, and an Ethereum one, whose URN does not. */
const JACKET = {
  name: "Jacket",
  urn: "urn:decentraland:matic:collections-v2:0x242e85d51f975e0fd3c6208e3e7be852bc8a11a0:3",
  contract: "0x242e85d51f975e0fd3c6208e3e7be852bc8a11a0",
  itemId: "3",
  tokenId: "315936875005671560093754083051011296956685286201647333762932932610",
  network: "MATIC",
};
const MASK = {
  name: "Mask",
  urn: "urn:decentraland:ethereum:collections-v1:halloween_2019:funny_skull_mask",
  contract: "0xc1f4b0eea2bd6690930e6c66efd3e197d620b9c2",
  itemId: "34",
  tokenId: "55",
  network: "ETHEREUM",
};
type Item = typeof JACKET;
const itemPage = (item: Item) => `/shop/item/${item.contract}/${item.itemId}`;
const tokenPage = (item: Item) => `/shop/token/${item.contract}/${item.tokenId}`;

const catalogueRow = (item: Item) => ({
  id: `${item.contract}-${item.itemId}`,
  itemId: item.itemId,
  name: item.name,
  thumbnail: "https://peer.example/thumbnail",
  contractAddress: item.contract,
  rarity: "epic",
  network: item.network,
  chainId: item.network === "MATIC" ? 137 : 1,
  category: "wearable",
  price: "0",
  isOnSale: false,
  available: 0,
  urn: item.urn,
  data: { wearable: { category: "hat", bodyShapes: ["BaseMale"], isSmart: false } },
});

const ownedRow = (item: Item) => ({
  nft: {
    id: `${item.contract}-${item.tokenId}`,
    category: "wearable",
    contractAddress: item.contract,
    tokenId: item.tokenId,
    name: item.name,
    image: "https://peer.example/image",
    network: item.network,
    data: { wearable: { category: "hat", bodyShapes: ["BaseMale"], rarity: "epic", isSmart: false } },
  },
  order: null,
});

/** The node's answers: the profile wears `wearables`, and the catalogue answers as `catalogue` does. */
function node(wearables: string[], catalogue: (network: string) => unknown = catalogueOf) {
  net.getJSON.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://node");
    if (url.pathname === `/lambdas/profile/${OWNER}`) {
      return { timestamp: 1, avatars: [{ name: "Alice", hasClaimedName: true, description: "", avatar: { snapshots: {}, wearables } }] };
    }
    if (url.pathname === "/shop-api/v3/catalog/items") return catalogue(url.searchParams.get("network") ?? "");
    if (url.pathname === "/marketplace-api/v1/nfts") return { data: [ownedRow(JACKET), ownedRow(MASK)], total: 2 };
    throw new Error(`unexpected read: ${path}`);
  });
}

function catalogueOf(network: string) {
  const data = [JACKET, MASK].filter((item) => item.network === network).map(catalogueRow);
  return { data, total: data.length };
}

const worn = (item: Item) => `${item.urn}:${item.tokenId}`;
const reads = () => net.getJSON.mock.calls.map(([path]) => new URL(path, "http://node").pathname).sort();

function Page() {
  const params = useParams();
  return <ProfilePage address={params.address ?? ""} tabSegment={params.tab} ownOnServer={undefined} sid="sid" />;
}

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{ path: "/profile/:address/:tab?", Component: Page }], { initialEntries: [`/profile/${OWNER}`] });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function signIn(address: string | null) {
  auth.state = { identity: address && { signer: address }, isConnected: address !== null, address };
}

/** The first page a file renders can take over a second on a busy machine. */
const SETTLE = { timeout: 5000 };

/** Every link of the item's card: its title (which covers the image) and its action. */
async function cardLinks(name: string): Promise<(string | null)[]> {
  const card = (await screen.findByRole("link", { name }, SETTLE)).closest("article") as HTMLElement;
  return within(card).getAllByRole("link").map((link) => link.getAttribute("href"));
}

const viewHref = async (name: string) => (await screen.findByRole("link", { name: `View ${name}` }, SETTLE)).getAttribute("href");

beforeEach(() => node([worn(JACKET), worn(MASK)]));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("equipped items on the member's own profile", () => {
  beforeEach(() => signIn(OWNER));

  it.each([
    ["Polygon", JACKET],
    ["Ethereum", MASK],
  ])("opens the worn %s token from the card and its View", async (_network, item) => {
    open();

    expect(await cardLinks(item.name)).toEqual([tokenPage(item), tokenPage(item)]);
  });

  it("gives View the same page as My Assets, on both networks", async () => {
    const router = open();
    const overview = [await viewHref("Jacket"), await viewHref("Mask")];

    await act(() => router.navigate(`/profile/${OWNER}/assets`));
    await screen.findByText("2 assets");

    expect([await viewHref("Jacket"), await viewHref("Mask")]).toEqual(overview);
  });

  it("reads the profile once and the catalogue once per network, and no owned tokens", async () => {
    open();
    await cardLinks("Jacket");

    expect(reads()).toEqual([`/lambdas/profile/${OWNER}`, "/shop-api/v3/catalog/items", "/shop-api/v3/catalog/items"]);
  });

  it("keeps the catalogue page for an item worn without a token id, next to one with it", async () => {
    node([JACKET.urn, worn(MASK)]);
    open();

    expect(await cardLinks("Jacket")).toEqual([itemPage(JACKET), itemPage(JACKET)]);
    expect(await cardLinks("Mask")).toEqual([tokenPage(MASK), tokenPage(MASK)]);
  });

  it("keeps the other network's token link when one network's catalogue read fails", async () => {
    node([worn(JACKET), worn(MASK)], (network) => {
      if (network === "ETHEREUM") throw new Error("502");
      return catalogueOf(network);
    });
    open();

    expect(await cardLinks("Jacket")).toEqual([tokenPage(JACKET), tokenPage(JACKET)]);
    expect(screen.queryByRole("link", { name: "Mask" })).toBeNull();
  });

  it("offers no item link while the catalogue loads", async () => {
    node([worn(JACKET)], () => new Promise(() => {}));
    open();

    expect(await screen.findByText("Loading equipped items")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Jacket/ })).toBeNull();
  });

  it("offers Try again and no item link when the catalogue fails", async () => {
    node([worn(JACKET)], () => {
      throw new Error("502");
    });
    open();

    expect(await screen.findByText("Equipped items are unavailable right now.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Jacket/ })).toBeNull();
  });
});

describe.each([
  ["signed out", null],
  ["signed in as someone else", VISITOR],
])("equipped items on another member's profile, %s", (_session, address) => {
  beforeEach(() => signIn(address));

  it("keeps the catalogue page and View in Shop on both networks", async () => {
    open();

    expect(await cardLinks("Jacket")).toEqual([itemPage(JACKET), itemPage(JACKET)]);
    expect(await cardLinks("Mask")).toEqual([itemPage(MASK), itemPage(MASK)]);
    expect(screen.getByRole("link", { name: "View in Shop: Jacket" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "View Jacket" })).toBeNull();
  });

  it("makes the same reads as before: the profile and the catalogue", async () => {
    open();
    await cardLinks("Jacket");

    expect(reads()).toEqual([`/lambdas/profile/${OWNER}`, "/shop-api/v3/catalog/items", "/shop-api/v3/catalog/items"]);
  });
});
