import { describe, expect, it } from "vitest";

import type { CartLine } from "../model/purchase";
import { emailTradingAccess, emailTradingToken, isResale, lineAudience, listingTypeFor, marketplaceAccess, needsMarketplace, type MarketplaceAudience } from "./access-rule";
import { SIGNED_OUT, type Session } from "../model/settlement";
import { evmAddress } from "../model/address";

/** Only the fields the rule reads. */
function line(token: "item" | "token", opts: { category?: string; name?: string; rentalId?: string } = {}): CartLine {
  return {
    asset: { token: token === "item" ? { kind: "item", itemId: "7" } : { kind: "token", tokenId: "42" } },
    listing: { name: opts.name, rentalId: opts.rentalId },
    display: { category: opts.category ?? "wearable" },
  } as unknown as CartLine;
}

describe("which cart lines are the Marketplace's", () => {
  it("a collection item's mint and a NAME registration are the Shop's; a resale, NAME resale and a rental are not", () => {
    expect(needsMarketplace(line("item"))).toBe(false);
    expect(needsMarketplace(line("token", { category: "ens", name: "nacho" }))).toBe(false);
    expect(needsMarketplace(line("token"))).toBe(true);
    expect(needsMarketplace(line("token", { category: "ens" }))).toBe(true);
    expect(needsMarketplace(line("token", { category: "parcel", rentalId: "r1" }))).toBe(true);
    expect(needsMarketplace(line("item", { rentalId: "r1" }))).toBe(true);
  });
});

describe("the listings a visitor is offered", () => {
  it("every kind with the Marketplace, primary sales only without it", () => {
    expect(listingTypeFor(true)).toBeUndefined();
    expect(listingTypeFor(false)).toBe("primary");
  });

  it("a row is a resale when it names a token or says it is secondary", () => {
    expect(isResale({ tokenId: "42" })).toBe(true);
    expect(isResale({ listingType: "secondary" })).toBe(true);
    expect(isResale({ tokenId: null, listingType: "primary" })).toBe(false);
    expect(isResale({})).toBe(false);
  });
});

describe("who a Marketplace feature is for", () => {
  const web3: Session = { kind: "web3", wallet: evmAddress("0x0000000000000000000000000000000000000001") };
  const web2: Session = { kind: "web2", account: evmAddress("0x0000000000000000000000000000000000000002") };
  const out: Session = SIGNED_OUT;
  const access = (session: Session, audience: MarketplaceAudience, manaHeld?: boolean | null) => marketplaceAccess(true, { session, resolving: false, manaHeld }, true, audience);

  it("is off with the flag off or the node not offering resales, and waits while the flag or the session is unknown", () => {
    expect(marketplaceAccess(false, { session: web3, resolving: false }, true, "everyone")).toBe("off");
    expect(marketplaceAccess(true, { session: web3, resolving: false }, false, "everyone")).toBe("off");
    expect(marketplaceAccess(null, { session: web3, resolving: false }, true, "mana")).toBe("pending");
    expect(marketplaceAccess(true, { session: web3, resolving: true }, true, "mana")).toBe("pending");
  });

  it("`everyone` takes any visitor, signed out included", () => {
    expect([web3, web2, out].map((s) => access(s, "everyone"))).toEqual(["on", "on", "on"]);
  });

  it("`mana` takes a web3 session, and a web2 account only while it holds Polygon MANA", () => {
    expect(access(web3, "mana")).toBe("on");
    expect(access(web2, "mana", true)).toBe("on");
    expect(access(web2, "mana", false)).toBe("off");
    expect(access(out, "mana", true)).toBe("off");
  });

  it("`mana` holds a web2 account pending while its MANA is still being read, so a gate never sends a holder away", () => {
    expect(access(web2, "mana", null)).toBe("pending");
  });

  it("`mana` leaves a web2 account off when no host reads its MANA", () => {
    expect(access(web2, "mana")).toBe("off");
  });

  it("an account that sends on Ethereum counts as a holder on that page, and only as one", () => {
    const sends = (session: Session, audience: MarketplaceAudience, over: { flag?: boolean | null; resolving?: boolean; offered?: boolean; manaHeld?: boolean | null } = {}) =>
      marketplaceAccess(over.flag === undefined ? true : over.flag, { session, resolving: over.resolving ?? false, manaHeld: over.manaHeld ?? false, sendsOnEthereum: true }, over.offered ?? true, audience);
    expect(sends(web2, "mana")).toBe("on");
    expect(sends(web2, "mana", { manaHeld: null })).toBe("on");
    // Everything else answers as before: the switch, the node, the session still resolving, and every other audience.
    expect(sends(web2, "mana", { flag: false })).toBe("off");
    expect(sends(web2, "mana", { flag: null })).toBe("pending");
    expect(sends(web2, "mana", { offered: false })).toBe("off");
    expect(sends(web2, "mana", { resolving: true })).toBe("pending");
    expect(sends(web2, "web3")).toBe("off");
    expect(sends(out, "mana")).toBe("off");
  });

  it("`resales` takes whoever `mana` takes and a visitor who isn't signed in, still waiting on the flag and the session", () => {
    expect(access(out, "resales")).toBe("on");
    expect([true, false, null, undefined].map((held) => access(web2, "resales", held))).toEqual([true, false, null, undefined].map((held) => access(web2, "mana", held)));
    expect(access(web3, "resales")).toBe("on");
    expect(marketplaceAccess(true, { session: web2, resolving: false, sendsOnEthereum: true }, true, "resales")).toBe("on");
    for (const audience of ["resales", "ethereumResales"] as const) {
      expect(marketplaceAccess(false, { session: out, resolving: false }, true, audience)).toBe("off");
      expect(marketplaceAccess(true, { session: out, resolving: false }, false, audience)).toBe("off");
      expect(marketplaceAccess(null, { session: out, resolving: false }, true, audience)).toBe("pending");
      expect(marketplaceAccess(true, { session: out, resolving: true }, true, audience)).toBe("pending");
    }
  });

  it("`ethereumResales` takes a web3 session, a visitor who isn't signed in, and a web2 account only where it can pay on Ethereum", () => {
    expect([web3, out].map((s) => access(s, "ethereumResales"))).toEqual(["on", "on"]);
    expect(access(web2, "ethereumResales", true)).toBe("off");
    expect([true, false].map((sendsOnEthereum) => marketplaceAccess(true, { session: web2, resolving: false, manaHeld: true, sendsOnEthereum }, true, "ethereumResales"))).toEqual(["on", "off"]);
    expect([null, false].map((flag) => marketplaceAccess(flag, { session: web2, resolving: false, sendsOnEthereum: true }, true, "ethereumResales"))).toEqual(["pending", "off"]);
  });

  it("a cart line is priced for who may see its sale: a Polygon resale, an Ethereum one, or a rental", () => {
    const on = (chainId: number, rentalId?: string) => lineAudience({ ...line("token", { rentalId }), asset: { chainId, token: { kind: "token", tokenId: "42" } } } as unknown as CartLine);
    expect([on(137), on(1), on(1, "r1"), on(137, "r1")]).toEqual(["resales", "ethereumResales", "web3", "web3"]);
  });

  it("`web3` takes a web3 session only, whatever MANA a web2 account holds", () => {
    expect(access(web3, "web3")).toBe("on");
    expect(access(web2, "web3", true)).toBe("off");
    expect(access(out, "web3")).toBe("off");
  });
});

describe("when an email account sells, re-prices or takes down a resale of its own", () => {
  const web2: Session = { kind: "web2", account: evmAddress("0x00000000000000000000000000000000000000a1") };
  const web3: Session = { kind: "web3", wallet: evmAddress("0x00000000000000000000000000000000000000a1") };

  it("should be on only with the Marketplace on for it, the switch on, an email session and its in-app signer here", () => {
    expect(emailTradingAccess("on", true, web2, true)).toBe("on");
    expect(emailTradingAccess("on", true, web2, false)).toBe("off");
    expect(emailTradingAccess("on", true, web3, true)).toBe("off");
    expect(emailTradingAccess("on", true, SIGNED_OUT, true)).toBe("off");
    expect(emailTradingAccess("on", false, web2, true)).toBe("off");
  });

  it("should keep the Marketplace's own answer: off stays off, and pending waits", () => {
    expect(emailTradingAccess("off", true, web2, true)).toBe("off");
    expect(emailTradingAccess("pending", true, web2, true)).toBe("pending");
  });

  it("should wait while the switch is unread, and grant nothing then", () => {
    expect(emailTradingAccess("on", null, web2, true)).toBe("pending");
    expect(emailTradingAccess("on", null, web2, false)).toBe("off");
  });

  it("should relax only the audience: the Marketplace's switch, the host's resales and the wallet's readiness still hold", () => {
    const relaxed = (flag: boolean | null, offered: boolean, resolving: boolean) => marketplaceAccess(flag, { session: web2, resolving }, offered, "everyone");
    expect(emailTradingAccess(relaxed(true, true, false), true, web2, true)).toBe("on");
    expect(emailTradingAccess(relaxed(false, true, false), true, web2, true)).toBe("off");
    expect(emailTradingAccess(relaxed(true, false, false), true, web2, true)).toBe("off");
    expect(emailTradingAccess(relaxed(true, true, true), true, web2, true)).toBe("pending");
  });

  it("should take only a Polygon collection's wearable or emote", () => {
    expect(emailTradingToken({ chainId: 137, category: "wearable" })).toBe(true);
    expect(emailTradingToken({ chainId: 80002, category: "emote" })).toBe(true);
    expect(emailTradingToken({ chainId: 1, category: "wearable" })).toBe(false);
    expect(emailTradingToken({ chainId: 137, category: "ens" })).toBe(false);
    expect(emailTradingToken({ chainId: 1, category: "parcel" })).toBe(false);
  });
});
