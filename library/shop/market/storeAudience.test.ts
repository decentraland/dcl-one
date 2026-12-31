import { describe, expect, it } from "vitest";

import { ShopApiError } from "../api/client";
import type { ShopClient } from "../api/shop";
import { fetchTopOwners, TopOwnersUnavailableError } from "./storeAudience";

const CREATOR = "0x00000000000000000000000000000000000000c1";

/** What the ranking of a store fails with when the server answers `status` with `body`. */
async function failureOf(status: number, body: unknown): Promise<unknown> {
  const topOwners = () => Promise.reject(new ShopApiError(`GET owners/top ${status}`, status, "/v1/owners/top", body));
  const client = { market: { topOwners } } as unknown as ShopClient;
  return fetchTopOwners(CREATOR, { first: 5, skip: 0 }, client).catch((error: unknown) => error);
}

describe("fetchTopOwners", () => {
  describe("when the ranking ran past the server's time limit", () => {
    it("should say the store is too large", async () => {
      const failure = await failureOf(503, { error: "Service Unavailable", message: "ranking the owners ran past its time bound", reason: "ranking-timeout" });
      expect(failure).toBeInstanceOf(TopOwnersUnavailableError);
      expect(failure).toMatchObject({ tooLarge: true });
    });
  });

  describe("when the 503 is about anything but the store", () => {
    it.each([
      ["another ranking is running", { error: "Service Unavailable", message: "sales analytics is busy", source: "sales-index" }],
      ["a read before the ranking ran out of time", { error: "Service Unavailable", message: "the read ran past its 10 s statement bound" }],
      ["an index is not published", { error: "Service Unavailable", message: "the nft index is not published", source: "nft-index" }],
      ["a gateway answers", "<html>503 Service Temporarily Unavailable</html>"],
      ["the answer is empty", null],
    ])("should not say the store is too large when %s", async (_, body) => {
      const failure = await failureOf(503, body);
      expect(failure).toBeInstanceOf(TopOwnersUnavailableError);
      expect(failure).toMatchObject({ tooLarge: false });
    });
  });

  describe("when the ranking fails in any other way", () => {
    it("should fail as any other read", async () => {
      expect(await failureOf(500, { error: "database error" })).toBeInstanceOf(ShopApiError);
    });
  });
});
