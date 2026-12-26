import { describe, expect, it } from "vitest";

import type { ShopTransport } from "../api/signer";
import { createShopClient } from "../api/shop";
import { landNetwork, landTokenId } from "./contracts";
import { fetchRentedLand, rentalsOf } from "./rented";
import { DAY_MS, type RentalListing } from "./rentalTerms";

const TENANT = `0x${"Ab".repeat(20)}`;
const LAND = landNetwork(1).land;
const ESTATE = landNetwork(1).estate;
const NOW = Date.UTC(2026, 11, 25);
const MANA = 10n ** 18n;
const TX = `0x${"7".repeat(64)}`;

function listing(over: Partial<RentalListing> & { x?: number; y?: number } = {}): RentalListing {
  const { x = 12, y = -4, ...rest } = over;
  return {
    id: `rental-${x},${y}`,
    nftId: `parcel-${LAND}-${landTokenId(x, y)}`,
    category: "parcel",
    searchText: `${x},${y}`,
    network: "ETHEREUM",
    chainId: 1,
    expiration: NOW,
    signature: "0x",
    nonces: ["0", "0", "0"],
    tokenId: landTokenId(x, y),
    contractAddress: LAND,
    rentalContractAddress: landNetwork(1).rentals,
    lessor: null,
    tenant: TENANT.toLowerCase(),
    status: "executed",
    createdAt: 0,
    updatedAt: 0,
    startedAt: NOW - DAY_MS,
    periods: [
      { minDays: 1, maxDays: 7, pricePerDay: String(2n * MANA) },
      { minDays: 30, maxDays: 30, pricePerDay: String(MANA) },
    ],
    target: "0x0000000000000000000000000000000000000000",
    rentedDays: 7,
    ...rest,
  };
}

const parcel = (x: number, y: number, name = "Parcel") => ({
  nft: { id: `${LAND}-${landTokenId(x, y)}`, contractAddress: LAND, tokenId: landTokenId(x, y), name, image: `https://node.test/api/v1/parcels/${x}/${y}/map.png`, data: { parcel: { x: String(x), y: String(y), description: null, estate: null } } },
});

type Answers = { listings?: RentalListing[]; land?: unknown[]; running?: { id: string; contractAddress: string; tokenId: string; operator?: string }[] | "down"; landDown?: boolean };

function node({ listings = [], land = [], running = [], landDown = false }: Answers) {
  const urls: URL[] = [];
  const transport: ShopTransport = async ({ url }) => {
    const u = new URL(url);
    urls.push(u);
    const answer = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
    if (u.pathname.endsWith("/v1/rentals-listings")) {
      const skip = Number(u.searchParams.get("offset"));
      return answer(200, { ok: true, data: { results: listings.slice(skip, skip + Number(u.searchParams.get("limit"))), total: listings.length } });
    }
    if (u.pathname.includes("/v1/rentals/")) return running === "down" ? answer(503, { ok: false, message: "The rentals index is not ready" }) : answer(200, { ok: true, data: { lessorRentals: [], tenantRentals: running } });
    if (landDown) return answer(503, { ok: false, message: "down" });
    const ids = u.searchParams.getAll("id");
    const data = (land as ReturnType<typeof parcel>[]).filter((r) => ids.includes(r.nft.id.toLowerCase()));
    return answer(200, { data, total: data.length });
  };
  return { client: createShopClient({ base: "https://node.test", mode: "canonical", signer: null, transport }), urls, at: (path: string) => urls.filter((u) => u.pathname.includes(path)) };
}

describe("the rentals a tenant's listings add up to", () => {
  it("costs its days at the price of the period they fall in, and ends after them", () => {
    expect(rentalsOf([listing()])).toMatchObject([{ days: 7, manaWei: 14n * MANA, startedAt: NOW - DAY_MS, endsAt: NOW + 6 * DAY_MS }]);
    expect(rentalsOf([listing({ rentedDays: 30 })])).toMatchObject([{ days: 30, manaWei: 30n * MANA }]);
  });

  it("says no cost when no period holds its days", () => {
    expect(rentalsOf([listing({ rentedDays: 12 })])).toMatchObject([{ days: 12, manaWei: null }]);
  });

  it("joins an extension to the rental it extends: its days follow the end", () => {
    const first = listing({ id: "first", startedAt: NOW - 5 * DAY_MS });
    const extension = listing({ id: "extension", startedAt: NOW - DAY_MS, rentedDays: 30 });
    expect(rentalsOf([extension, first])).toMatchObject([{ id: "first", startedAt: NOW - 5 * DAY_MS, days: 37, endsAt: NOW + 32 * DAY_MS, manaWei: 44n * MANA }]);
  });

  it("says no cost for the whole rental when its extension's isn't known", () => {
    expect(rentalsOf([listing({ id: "first", startedAt: NOW - 5 * DAY_MS }), listing({ id: "extension", rentedDays: 12 })])).toMatchObject([{ id: "first", days: 19, manaWei: null }]);
  });

  it("keeps a rental taken after the last one ended, or of another LAND, as its own", () => {
    const old = listing({ id: "old", startedAt: NOW - 20 * DAY_MS });
    expect(rentalsOf([old, listing({ id: "again" }), listing({ id: "other", x: 1, y: 1 })]).map((r) => r.id)).toEqual(["old", "again", "other"]);
  });
});

describe("the LAND an account rents", () => {
  it("lists what it rents now, newest first, with each one's name, map and transaction, and what ended apart", async () => {
    const { client, at } = node({
      listings: [
        listing({ id: "ended", x: 3, y: 3, startedAt: NOW - 40 * DAY_MS, status: "claimed" }),
        listing({ id: "older", x: 2, y: 2, startedAt: NOW - 3 * DAY_MS }),
        listing({ id: "newest" }),
      ],
      land: [parcel(12, -4), parcel(2, 2, "Corner Lot"), parcel(3, 3)],
      running: [{ id: `${TX}:12`, contractAddress: LAND, tokenId: landTokenId(12, -4) }],
    });
    const { active, ended } = await fetchRentedLand(TENANT, { client, now: NOW });
    // A parcel nobody named says which one it is.
    expect(active.map((r) => [r.id, r.name, r.txHash])).toEqual([
      ["newest", "Parcel 12,-4", TX],
      ["older", "Corner Lot", null],
    ]);
    expect(active[0]!.image).toBe("https://node.test/api/v1/parcels/12/-4/map.png");
    expect(ended.map((r) => [r.id, r.name, r.txHash])).toEqual([["ended", "Parcel 3,3", null]]);
    const query = at("/v1/rentals-listings")[0]!.searchParams;
    expect([query.get("tenant"), query.getAll("status"), query.get("history")]).toEqual([TENANT.toLowerCase(), ["executed", "claimed"], "true"]);
    expect(at("/v1/rentals/")[0]!.pathname).toMatch(new RegExp(`${TENANT.toLowerCase()}$`));
    expect(at("/v1/rentals/")[0]!.searchParams.get("chainId")).toBe("1");
  });

  it("lists what ended the last to end first, without the transaction of the same LAND's running rental", async () => {
    const { client } = node({
      listings: [
        listing({ id: "first", startedAt: NOW - 60 * DAY_MS, status: "claimed" }),
        listing({ id: "long", x: 3, y: 3, startedAt: NOW - 50 * DAY_MS, rentedDays: 30, status: "claimed" }),
        listing({ id: "short", x: 2, y: 2, startedAt: NOW - 45 * DAY_MS, status: "claimed" }),
        listing({ id: "running" }),
      ],
      land: [parcel(12, -4), parcel(2, 2), parcel(3, 3)],
      running: [{ id: `${TX}:12`, contractAddress: LAND, tokenId: landTokenId(12, -4) }],
    });
    const { active, ended } = await fetchRentedLand(TENANT, { client, now: NOW });
    expect(active.map((r) => [r.id, r.txHash])).toEqual([["running", TX]]);
    expect(ended.map((r) => [r.id, r.txHash])).toEqual([
      ["long", null],
      ["short", null],
      ["first", null],
    ]);
  });

  it("asks for nothing else when the account never rented", async () => {
    const { client, urls } = node({});
    expect(await fetchRentedLand(TENANT, { client, now: NOW })).toEqual({ active: [], ended: [] });
    expect(urls).toHaveLength(1);
  });

  it("says who operates each LAND it rents now", async () => {
    const other = `0x${"Cd".repeat(20)}`;
    const { client } = node({
      listings: [listing({ id: "mine" }), listing({ id: "theirs", x: 2, y: 2, startedAt: NOW - 2 * DAY_MS }), listing({ id: "unsaid", x: 3, y: 3, startedAt: NOW - 3 * DAY_MS })],
      land: [parcel(12, -4), parcel(2, 2), parcel(3, 3)],
      running: [
        { id: `${TX}:12`, contractAddress: LAND, tokenId: landTokenId(12, -4), operator: TENANT },
        { id: `${TX}:13`, contractAddress: LAND, tokenId: landTokenId(2, 2), operator: other },
        { id: `${TX}:14`, contractAddress: LAND, tokenId: landTokenId(3, 3) },
      ],
    });
    const { active } = await fetchRentedLand(TENANT, { client, now: NOW });
    expect(active.map((r) => r.operator)).toEqual([TENANT.toLowerCase(), other.toLowerCase(), null]);
  });

  it("keeps the rentals without their transaction when that read fails", async () => {
    const { client } = node({ listings: [listing()], land: [parcel(12, -4)], running: "down" });
    const { active } = await fetchRentedLand(TENANT, { client, now: NOW });
    expect(active.map((r) => [r.name, r.txHash])).toEqual([["Parcel 12,-4", null]]);
  });

  it("names a LAND that is gone by its listing, with no map", async () => {
    const estate = listing({ id: "estate", category: "estate", contractAddress: ESTATE, tokenId: "7", searchText: "corner estate", startedAt: NOW - 90 * DAY_MS });
    const { client } = node({ listings: [estate, { ...estate, id: "unnamed", tokenId: "8", searchText: "" }] });
    const { ended } = await fetchRentedLand(TENANT, { client, now: NOW });
    expect(ended.map((r) => [r.name, r.image])).toEqual([
      ["corner estate", null],
      ["Estate", null],
    ]);
  });

  it("fails when the LAND can't be read, rather than guess the names", async () => {
    const { client } = node({ listings: [listing()], landDown: true });
    await expect(fetchRentedLand(TENANT, { client, now: NOW })).rejects.toMatchObject({ status: 503 });
  });

  it("reads every page of rentals, and their LAND a few at a time", async () => {
    const listings = Array.from({ length: 130 }, (_, i) => listing({ id: `r${i}`, x: i - 60, y: 9 }));
    const { client, at } = node({ listings, land: listings.map((_, i) => parcel(i - 60, 9)) });
    const { active } = await fetchRentedLand(TENANT, { client, now: NOW });
    expect(active).toHaveLength(130);
    expect(at("/v1/rentals-listings").map((u) => u.searchParams.get("offset"))).toEqual(["0", "100"]);
    // Past what it reads, the oldest are the ones left out.
    expect(at("/v1/rentals-listings").map((u) => u.searchParams.get("sortDirection"))).toEqual(["desc", "desc"]);
    expect(at("/v1/nfts").map((u) => u.searchParams.getAll("id").length)).toEqual([40, 40, 40, 10]);
    // Only LAND is asked for: another index that is behind can't fail it or leave a LAND out.
    expect(at("/v1/nfts").every((u) => u.searchParams.get("isLand") === "true")).toBe(true);
  });
});
