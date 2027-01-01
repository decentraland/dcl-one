import { expect, it } from "vitest";

import { LAND_NETWORKS } from "@shop/land/contracts";

import { loader } from "./shop.token.$contractAddress.$tokenId_.manage";

const { land, estate, nameRegistrar } = LAND_NETWORKS[1]!;

it.each([
  ["a parcel", land, "", "#manage"],
  ["an Estate, with what its address carries", estate, "?from=builder", "#manage"],
  ["a parcel, its address in capitals", `0x${land.slice(2).toUpperCase()}`, "", "#manage"],
  ["a NAME", nameRegistrar, "?from=builder", ""],
  ["a wearable", "0x00000000000000000000000000000000000000c0", "", ""],
])("sends the old address that managed %s to its own page", (_, contract, search, hash) => {
  const answer = loader({ request: new Request(`https://example.org/shop/token/${contract}/7/manage${search}`), params: { contractAddress: contract, tokenId: "7" } } as never);
  expect([answer.status, answer.headers.get("location")]).toEqual([302, `/shop/token/${contract}/7${search}${hash}`]);
});
