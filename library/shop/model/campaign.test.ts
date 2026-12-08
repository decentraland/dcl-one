import { describe, expect, it } from "vitest";
import { campaignArt, campaignContracts, campaignItemIds, campaignText } from "./campaign";

const D = "a".repeat(64);
const M = "b".repeat(64);
const E = "c".repeat(64);

describe("campaignText", () => {
  it("reads the locale, else English", () => {
    expect(campaignText({ en: "JollyDays", es: "Fiestas" }, "es")).toBe("Fiestas");
    expect(campaignText({ en: "JollyDays" }, "ja")).toBe("JollyDays");
    expect(campaignText(null, "en")).toBe("");
  });
});

describe("campaignArt", () => {
  it("picks the locale's art and fills each slot from the desktop one", () => {
    const banner = { images: { en: { desktop: D, mobile: M }, es: { desktop: E } }, alt: { en: "x" }, cta: null, ctaSide: "right" as const, background: null };
    expect(campaignArt({ banner }, "es")).toEqual({ desktop: E, mobile: E, inWorld: E });
    expect(campaignArt({ banner }, "fr")).toEqual({ desktop: D, mobile: M, inWorld: D });
    expect(campaignArt({ banner: null }, "en")).toBeNull();
  });
});

describe("campaign selections", () => {
  it("names each item and contract once", () => {
    const items = [
      { network: "matic", contractAddress: "0xa", itemId: "1" },
      { network: "ethereum", contractAddress: "0xa", itemId: "1" },
    ];
    expect(campaignItemIds({ items })).toEqual(["0xa-1"]);
    expect(campaignContracts({ collections: [{ tag: "t", network: "matic", contractAddress: "0xb" }, { tag: "u", network: "matic", contractAddress: "0xb" }] })).toEqual(["0xb"]);
  });
});
