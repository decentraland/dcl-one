import { describe, expect, it } from "vitest";
import { CREDIT_PACKS } from "@shop/credits/packs";
import { bundledArtFor, grantedPackArt } from "./packArt";

describe("the picture of the pack a grant came from", () => {
  it("is the bundled picture of the pack with that many Credits", () => {
    CREDIT_PACKS.forEach((pack, index) => expect(grantedPackArt(pack.credits)).toBe(bundledArtFor(pack, index)));
    expect(new Set(CREDIT_PACKS.map((p) => grantedPackArt(p.credits))).size).toBe(CREDIT_PACKS.length);
  });

  it("is the nearest pack's for an amount no pack grants: the largest under it, or the smallest", () => {
    const [first, second, , last] = CREDIT_PACKS.map((pack, index) => bundledArtFor(pack, index));
    expect([7, 150, 9_999].map((credits) => grantedPackArt(credits))).toEqual([first, second, last]);
  });

  it("follows the node's catalogue: its picture for the pack, and the bundled one for its place without any", () => {
    const packs = [
      { id: "small", usd: 2, credits: 20 },
      { id: "big", usd: 20, credits: 200, artUrl: "https://node.test/big.webp" },
    ];
    expect(grantedPackArt(200, packs)).toBe("https://node.test/big.webp");
    expect(grantedPackArt(20, packs)).toBe(bundledArtFor(packs[0]!, 0));
    expect(grantedPackArt(100, [])).toBe(grantedPackArt(100));
  });
});
