import { describe, expect, it } from "vitest";

import { createShopClient } from "../api/shop";
import { fetchNftResult } from "./api";
import { landNetwork } from "./contracts";

const LESSOR = `0x${"ab".repeat(20)}`;
const { land, rentals } = landNetwork(1);

/** What a LAND's read answers with these rentals of it, the oldest first, as the node picks: the newest in a status asked for. */
async function rentalOf(owner: string, ...statuses: string[]) {
  const listed = statuses.map((status, i) => ({ id: `rental-${i}`, status, lessor: LESSOR }));
  const client = createShopClient({
    base: "https://node.test",
    mode: "canonical",
    signer: null,
    transport: async (req) => {
      const asked = new URL(req.url).searchParams.getAll("rentalStatus");
      const rental = listed.filter((r) => asked.includes(r.status)).at(-1) ?? null;
      return { status: 200, body: JSON.stringify({ data: [{ nft: { chainId: 1, contractAddress: land, tokenId: "1", owner }, order: null, rental }], total: 1 }) };
    },
  });
  return (await fetchNftResult(land, "1", { client }))?.rental?.id ?? null;
}

describe("the rental a LAND is read with", () => {
  it.each([
    ["one taken down after a rental, while the Rentals contract holds the LAND", rentals, ["executed", "cancelled"], "rental-1"],
    ["one open since", rentals, ["cancelled", "open"], "rental-1"],
    ["one under way", rentals, ["cancelled", "executed"], "rental-1"],
    ["none when the listing taken down is of a LAND in its account", LESSOR, ["cancelled"], null],
    ["none right after a claim, rather than a listing from before it", rentals, ["cancelled", "claimed"], null],
  ])("is %s", async (_what, owner, statuses, id) => {
    expect(await rentalOf(owner, ...statuses)).toBe(id);
  });
});
