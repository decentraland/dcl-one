import { describe, expect, it } from "vitest";

import { createShopClient } from "../api/shop";
import { fetchNftResult } from "./api";
import { landNetwork } from "./contracts";

const LESSOR = `0x${"ab".repeat(20)}`;
const { land, rentals } = landNetwork(1);
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

/** What a LAND's read answers with these rentals of it, the oldest first, as the node picks: the newest in a status asked for. */
async function rentalOf(owner: string, ...statuses: string[]) {
  return (await read(owner, statuses))?.id ?? null;
}

/** `endsIn`: the days left of the rental the chain says runs, or ended; undefined when that can't be read. */
async function read(owner: string, statuses: string[], endsIn?: number) {
  const listed = statuses.map((status, i) => ({ id: `rental-${i}`, status, lessor: LESSOR, chainId: 1, contractAddress: land, tokenId: "1", ...(status === "executed" ? { startedAt: Date.now() - 10 * DAY * 1000, rentedDays: 7 } : {}) }));
  const client = createShopClient({
    base: "https://node.test",
    mode: "canonical",
    signer: null,
    transport: async (req) => {
      const url = new URL(req.url);
      if (url.pathname.includes("/rentals/")) {
        if (endsIn === undefined) return { status: 503, body: JSON.stringify({ ok: false }) };
        const whole = { id: "0x01:1", contractAddress: land, tokenId: "1", lessor: LESSOR, tenant: LESSOR, operator: null, startedAt: now() - 10 * DAY, endsAt: now() + endsIn * DAY };
        return { status: 200, body: JSON.stringify({ ok: true, data: { lessorRentals: [whole], tenantRentals: [] } }) };
      }
      const asked = url.searchParams.getAll("rentalStatus");
      const rental = listed.filter((r) => asked.includes(r.status)).at(-1) ?? null;
      return { status: 200, body: JSON.stringify({ data: [{ nft: { chainId: 1, contractAddress: land, tokenId: "1", owner }, order: null, rental }], total: 1 }) };
    },
  });
  return (await fetchNftResult(land, "1", { client }))?.rental ?? null;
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

  it("is the one still running when its lessor listed the LAND again meanwhile and took that down", async () => {
    expect(await read(rentals, ["executed", "cancelled"], 4)).toMatchObject({ id: "rental-0", status: "executed", rentedDays: expect.closeTo(14, 3) });
  });

  it("is the listing taken down once that one is over", async () => {
    expect(await read(rentals, ["executed", "cancelled"], -3)).toMatchObject({ id: "rental-1", status: "cancelled" });
  });
});
