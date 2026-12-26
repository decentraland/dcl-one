import { describe, expect, it } from "vitest";

import { landNetwork } from "../../land/contracts";
import { CHAIN } from "../../model/chain";
import { checkEthereumRental } from "./ethereumListing";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import type { RentalIntent } from "./rentalIntent";
import { boundKind } from "./signingIntent";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const OTHER = `0x${"b2".repeat(20)}`;
const ZERO = `0x${"00".repeat(20)}`;
const NET = landNetwork(CHAIN.ETHEREUM);
const M = 10n ** 18n;
const UNTIL = 1_900_000_000_000;

const rental = (over: Partial<RentalIntent> = {}): RentalIntent => ({ kind: "rentalListing", account: ACCOUNT, chainId: CHAIN.ETHEREUM, contract: NET.land, tokenId: 7n, pricePerDay: 5n * M, days: [7, 30], expiresAtMs: UNTIL, indexes: [0n, 1n, 4n], ...over });

/** Written out, not taken from the builder: a change there must not change what is accepted. */
const typed = (message: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  domain: { name: "Rentals", version: "1", chainId: 1, verifyingContract: NET.rentals },
  types: {
    EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }],
    Listing: [
      { name: "signer", type: "address" },
      { name: "contractAddress", type: "address" },
      { name: "tokenId", type: "uint256" },
      { name: "expiration", type: "uint256" },
      { name: "indexes", type: "uint256[3]" },
      { name: "pricePerDay", type: "uint256[]" },
      { name: "maxDays", type: "uint256[]" },
      { name: "minDays", type: "uint256[]" },
      { name: "target", type: "address" },
    ],
  },
  primaryType: "Listing",
  message: { signer: ACCOUNT, contractAddress: NET.land, tokenId: "7", expiration: String(UNTIL / 1000), indexes: ["0", "1", "4"], pricePerDay: [String(5n * M), String(5n * M)], maxDays: ["7", "30"], minDays: ["7", "30"], target: ZERO, ...message },
  ...over,
});

function check(intent: RentalIntent = rental(), data: unknown = typed(), chainId: number = CHAIN.ETHEREUM): MismatchReason | "passed" {
  try {
    checkEthereumRental(intent, data, chainId);
    return "passed";
  } catch (e) {
    if (e instanceof IntentMismatchError) return e.reason;
    throw e;
  }
}

describe("a LAND an email account offers for rent", () => {
  it("should take a parcel and an Estate, exactly as confirmed, and be signed only against an intent", () => {
    expect(check()).toBe("passed");
    expect(check(rental({ contract: NET.estate }), typed({ contractAddress: NET.estate }))).toBe("passed");
    expect(boundKind(typed())).toBe("rental");
  });

  it.each<[string, Record<string, unknown>, MismatchReason]>([
    ["another account's", { signer: OTHER }, "from"],
    ["another LAND", { tokenId: "8" }, "sent"],
    ["another registry", { contractAddress: NET.estate }, "sent"],
    ["a later date", { expiration: String(UNTIL / 1000 + 1) }, "expiration"],
    ["an earlier date", { expiration: String(UNTIL / 1000 - 1) }, "expiration"],
    ["an index ahead of the contract's, which its removal wouldn't end", { indexes: ["0", "1", "5"] }, "checks"],
    ["a fourth index", { indexes: ["0", "1", "4", "0"] }, "checks"],
    ["a lower price for one period", { pricePerDay: [String(5n * M), "1"] }, "received"],
    ["a longer period", { maxDays: ["7", "365"] }, "received"],
    ["fewer days than its period", { minDays: ["1", "30"] }, "received"],
    ["one more period", { pricePerDay: [String(5n * M), String(5n * M), String(5n * M)], maxDays: ["7", "30", "90"], minDays: ["7", "30", "90"] }, "received"],
    ["a chosen tenant", { target: OTHER }, "allowedRoot"],
    ["a field more", { extra: "0" }, "message"],
  ])("should refuse %s", (_, message, reason) => {
    expect(check(rental(), typed(message))).toBe(reason);
  });

  it.each<[string, Record<string, unknown>, MismatchReason]>([
    ["another contract's domain", { domain: { ...typed().domain, verifyingContract: OTHER } }, "domain"],
    ["another chain's domain", { domain: { ...typed().domain, chainId: 137 } }, "domain"],
    ["a domain with a salt", { domain: { ...typed().domain, salt: "0x" } }, "domain"],
    ["another type", { types: { ...typed().types, Listing: typed().types.Listing.slice(1) } }, "types"],
    ["a type more", { types: { ...typed().types, Trade: [] } }, "types"],
    ["another primary type", { primaryType: "Trade" }, "kind"],
  ])("should refuse %s", (_, over, reason) => {
    expect(check(rental(), typed({}, over))).toBe(reason);
  });

  it.each<[string, Partial<RentalIntent>, MismatchReason]>([
    ["a NAME", { contract: NET.nameRegistrar }, "contract"],
    ["another chain's LAND", { contract: landNetwork(CHAIN.SEPOLIA).land }, "contract"],
    ["no period", { days: [] }, "intent"],
    ["a period the Shop doesn't offer", { days: [8] }, "intent"],
    ["the same period twice", { days: [7, 7] }, "intent"],
    ["no price", { pricePerDay: 0n }, "intent"],
    ["a cost past the ceiling", { pricePerDay: 10n ** 26n }, "intent"],
  ])("should refuse a confirmation of %s", (_, over, reason) => {
    expect(check(rental(over))).toBe(reason);
  });

  it("should refuse a chain that isn't this build's, and any other intent", () => {
    expect(check(rental(), typed(), CHAIN.SEPOLIA)).toBe("chain");
    expect(check({ kind: "listing" } as never)).toBe("kind");
  });
});
