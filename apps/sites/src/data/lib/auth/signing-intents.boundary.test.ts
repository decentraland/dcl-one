// Who may confirm a signing intent, and who may sign a trade or an NFT transfer (`@shop/market/lib/intentProvider`).
// The in-app wallet refuses those on a plain request, so a signer left off its confirmation would fail at runtime for
// email accounts; this test catches it first. A new call site fails here until it is added on purpose, with the
// confirmation it signs under.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = join(__dirname, "../../../../../..");
const ROOTS = ["apps/sites/src", "apps/bevy-explorer/src/play", "library"];

function sources(): Map<string, string> {
  const found = new Map<string, string>();
  for (const root of ROOTS) {
    for (const entry of readdirSync(join(REPO, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.(test|spec)\.tsx?$/.test(entry.name)) continue;
      const path = relative(REPO, join(entry.parentPath, entry.name));
      if (/(^|\/)(node_modules|test|tests|dist|build)\//.test(path) || /(^|\/)testing\.tsx?$/.test(path)) continue;
      // Code only: imports, strings and comments don't sign anything.
      const code = readFileSync(join(REPO, path), "utf8")
        .replace(/^\s*(import|export)\s[^;]*?\sfrom\s+["'][^"']+["'];?/gm, "")
        .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""')
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      found.set(path, code);
    }
  }
  return found;
}

const FILES = sources();

/** The modules that use `name`, its own module (where it is defined) left out. */
function users(name: string, definedIn: string): string[] {
  const word = new RegExp(`\\b${name}\\b`);
  return [...FILES].filter(([path, code]) => path !== definedIn && word.test(code)).map(([path]) => path).sort();
}

const SITES = "apps/sites/src";
const SHOP = `${SITES}/features/shop`;

// Where the account confirms: each turns what its screen showed into a confirmed intent. The creators' orders are
// confirmed where they are built (sales.ts) and bound by the hook that signs them. Until the creators' pages build the
// intent from the form themselves, that intent mirrors the order's own params: it pins what is signed to them, not to
// what the screen showed.
const CONFIRMATION_POINTS: Record<string, { binds: string }> = {
  [`${SHOP}/seller/pages/TokenSell.tsx`]: { binds: `${SHOP}/seller/pages/TokenSell.tsx` },
  [`${SHOP}/seller/components/PrimaryListModal.tsx`]: { binds: `${SHOP}/seller/components/PrimaryListModal.tsx` },
  [`${SHOP}/seller/components/ImportListings.tsx`]: { binds: `${SHOP}/seller/components/ImportListings.tsx` },
  [`${SHOP}/market/pages/TokenBid.tsx`]: { binds: `${SHOP}/market/pages/TokenBid.tsx` },
  [`${SHOP}/market/pages/TokenTransfer.tsx`]: { binds: `${SHOP}/market/pages/TokenTransfer.tsx` },
  [`${SITES}/data/lib/creators/sales.ts`]: { binds: `${SITES}/features/creators/hooks/useSales.ts` },
  ["apps/bevy-explorer/src/play/shell/gift/guard.ts"]: { binds: "apps/bevy-explorer/src/play/shell/gift/guard.ts" },
};

// Every way a trade or an NFT transfer gets signed, with the only modules that may use it: a confirmation point, or a
// step between one and the builder that passes on the wallet it was given.
const SIGNERS: { name: string; definedIn: string; users: string[] }[] = [
  { name: "tradeTypedData", definedIn: `${SHOP}/market/lib/trades.ts`, users: [] },
  { name: "createManaListing", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/seller/pages/TokenSell.tsx`] },
  { name: "createUsdPeggedListing", definedIn: `${SHOP}/market/lib/trades.ts`, users: [] },
  {
    name: "createPrimaryUsdPeggedListing",
    definedIn: `${SHOP}/market/lib/trades.ts`,
    users: [`${SHOP}/seller/components/PrimaryListModal.tsx`, `${SHOP}/seller/lib/import.ts`],
  },
  { name: "importListing", definedIn: `${SHOP}/seller/lib/import.ts`, users: [`${SHOP}/seller/components/ImportListings.tsx`] },
  { name: "createBidTrade", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/market/purchase/bids.ts`] },
  { name: "placeBid", definedIn: `${SHOP}/market/purchase/bids.ts`, users: [`${SHOP}/market/pages/TokenBid.tsx`] },
  { name: "transferItem", definedIn: `${SHOP}/market/purchase/transfer.ts`, users: [`${SHOP}/market/pages/TokenTransfer.tsx`] },
  { name: "tradeSigner", definedIn: `${SITES}/data/lib/creators/trades.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "sellItem", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "updatePrice", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "guardedGiftProvider", definedIn: "apps/bevy-explorer/src/play/shell/gift/guard.ts", users: ["apps/bevy-explorer/src/play/shell/gift/gifting.ts"] },
];

describe("signing intents", () => {
  it("finds the sources it reads", () => {
    expect(FILES.size).toBeGreaterThan(500);
    for (const path of Object.keys(CONFIRMATION_POINTS)) expect(FILES.has(path), path).toBe(true);
  });

  it("are confirmed only at the confirmation points", () => {
    expect(users("confirmIntent", "library/shop/market/lib/intentProvider.ts")).toEqual(Object.keys(CONFIRMATION_POINTS).sort());
  });

  it("bind the wallet at each confirmation point", () => {
    for (const { binds } of Object.values(CONFIRMATION_POINTS)) expect(FILES.get(binds), binds).toMatch(/\bintentProvider\(/);
  });

  it.each(SIGNERS)("leave $name to its listed users", ({ name, definedIn, users: expected }) => {
    expect(FILES.get(definedIn), definedIn).toMatch(new RegExp(`\\b${name}\\b`));
    expect(users(name, definedIn)).toEqual([...expected].sort());
  });

  it("register a bound entry only for the in-app wallet", () => {
    expect(users("registerBoundSigner", "library/shop/market/lib/intentProvider.ts")).toEqual([`${SITES}/data/lib/auth/shop-wallet.ts`]);
  });

  it("set where a browser wallet's mismatches are counted in one place", () => {
    expect(users("setIntentMismatchReporter", "library/shop/market/lib/intentReports.ts")).toEqual([`${SITES}/data/lib/auth/signing-intent-report.ts`]);
    // Installed by the app's root, so it is set on every page before any flow can sign.
    expect(users("installSigningIntentReporter", `${SITES}/data/lib/auth/signing-intent-report.ts`)).toEqual([`${SITES}/routes/root.tsx`]);
  });

  it("confirm a primary listing with the uses its builder signs", () => {
    // The builder signs at least one whole use; a screen's raw count (none left, a fraction) would be a mismatch.
    expect(users("primaryListingUses", `${SHOP}/market/lib/trades.ts`)).toEqual([
      `${SHOP}/seller/components/ImportListings.tsx`,
      `${SHOP}/seller/components/PrimaryListModal.tsx`,
    ]);
    for (const path of [`${SHOP}/seller/components/ImportListings.tsx`, `${SHOP}/seller/components/PrimaryListModal.tsx`]) {
      const confirmed = FILES.get(path)!.match(/confirmIntent\(\{[\s\S]*?\}\);/)?.[0] ?? "";
      expect(confirmed, path).toMatch(/\buses: primaryListingUses\(/);
    }
  });
});
