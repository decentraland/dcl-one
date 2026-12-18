import { describe, expect, it } from "vitest";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { orgApiUrl, orgHref, parseOrgRequest, type OrgRequest } from "./org-catalog";

const parse = (path: string) => parseOrgRequest(new URL(path, "https://shop.example"));
const item = "0x1111111111111111111111111111111111111111";
const { land, estate } = LAND_NETWORKS[CHAIN.ETHEREUM];
const maxToken = ((1n << 256n) - 1n).toString();

describe("choosing the public org catalogue", () => {
  it.each(["/shop", "/shop/overview", "/shop/items/"])("opens the sales grid at %s with an explicit selector", (path) => {
    expect(parse(path + "?catalog=org")).toEqual({ op: "items", page: 1 });
  });

  it.each([
    "/shop/items", "/shop/items?catalog=", "/shop/items?catalog=Org",
    "/shop/items?catalog=org&catalog=org", "/shop/items?catalog=org&catalog=local",
    "/shop/items?view=mobile-iap&catalog=org", "/shop/cart?catalog=org", "/shop/my-items?catalog=org",
    "/shop?tab=cart&catalog=org", "/shop/items/creator/" + item + "?catalog=org",
    "/shop/token/" + item + "/0?catalog=org", "/shop/token/" + LAND_NETWORKS[CHAIN.SEPOLIA].land + "/0?catalog=org",
    "/shop/token/" + land + "/0/bid?catalog=org", "/shop/item/" + item + "/0/buy/status?catalog=org",
    "/shop/item/" + item + "/-1?catalog=org", "/shop/item/" + item + "/01?catalog=org",
    "/shop/token/" + land + "/" + (1n << 256n) + "?catalog=org",
    "/shop/item/invalid/0?catalog=org",
  ])("stays local at %s", (path) => {
    expect(parse(path)).toBeNull();
  });

  const requests: OrgRequest[] = [
    { op: "items", page: 1 },
    { op: "lands", page: 1 },
    { op: "items", page: 5, q: "hat & / ? #", category: "wearable", deals: true, sort: "price-asc" },
    { op: "item", contractAddress: item, itemId: "0" },
    { op: "lands", page: 1000, section: "parcels", search: "Town", sortBy: "cheapest" },
    { op: "land", contractAddress: land, tokenId: maxToken },
    { op: "land", contractAddress: estate, tokenId: "1234" },
  ];
  it.each(requests)("shares exactly the same source and filters for page and resource links ($op)", (input) => {
    expect(parse(orgHref(input))).toEqual(input);
    expect(parse(orgApiUrl(input))).toEqual(input);
  });

  it("skips non-catalogue page parameters when composing resource links", () => {
    const input = parse("/shop/items?catalog=org&src=email&owner=secret&q=hello%20world#top")!;
    expect(input).toEqual({ op: "items", q: "hello world", page: 1 });
    expect(orgApiUrl(input)).toBe("/api/shop-catalog?catalog=org&op=items&q=hello+world");
  });

  it.each([
    "op=unknown", "op=items&op=land", "op=items&url=https://invalid.example", "op=items&owner=" + item,
    "op=items&q=" + "x".repeat(101), "op=items&page=0", "op=items&page=1001", "op=items&page=1.5",
    "op=items&page=", "op=lands&page=", "op=lands&page=01",
    "op=items&sort=invalid", "op=items&deals=1", "op=items&category=parcel", "op=items&q=a&q=b",
    "op=item&contractAddress=" + item, "op=lands&section=names", "op=lands&sortBy=rental_listing_date",
    "op=land&contractAddress=" + estate + "&tokenId=0&section=parcels",
  ])("rejects invalid or private input in a resource request (%s)", (query) => {
    expect(parse("/api/shop-catalog?catalog=org&" + query)).toBeNull();
  });
});
