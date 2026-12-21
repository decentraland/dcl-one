// Who may confirm a signing intent, and who may sign a trade, an NFT transfer or a purchase
// (`@shop/market/lib/intentProvider`). The in-app wallet refuses those on a plain request, so a signer left off its
// confirmation would fail at runtime for email accounts; this test catches it first. A new call site fails here until it
// is added on purpose, with the confirmation it signs under.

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

/** The modules that use `name`, its own modules (where it is defined: two may share a name) left out. */
function users(name: string, definedIn: string | readonly string[]): string[] {
  const own = typeof definedIn === "string" ? [definedIn] : definedIn;
  const word = new RegExp(`\\b${name}\\b`);
  return [...FILES].filter(([path, code]) => !own.includes(path) && word.test(code)).map(([path]) => path).sort();
}

/**
 * Whether `code` calls `name` directly, by that name, with a second argument of its own: a comma inside a nested call,
 * array or object is not one. It reads direct calls only: a call through an alias, a spread or a reference passed on is
 * not seen, which is why the modules allowed to make a client are also held to direct calls (`indirectUses`).
 */
function callsWithTwoArguments(code: string, name: string): boolean {
  for (const match of code.matchAll(new RegExp(`\\b${name}\\s*\\(`, "g"))) {
    let depth = 0;
    for (let i = match.index + match[0].length; i < code.length; i++) {
      const c = code[i];
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) break;
        depth--;
      } else if (c === "," && depth === 0) return true;
    }
  }
  return false;
}

/**
 * Where `code` names `name` other than to import it, to call it directly by that name with arguments of its own, or in a
 * comment: an alias, a spread, a property read, a reference handed on. Each is a way to call it unseen.
 */
function indirectUses(code: string, name: string): string[] {
  const word = new RegExp(`\\b${name}\\b`, "g");
  const plain = code
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1")
    .replace(/import\s+(?:type\s+)?\{[^}]*\}\s*from\s*["'][^"']+["'];?/g, (line) => line.replace(word, ""));
  const uses: string[] = [];
  for (const match of plain.matchAll(word)) {
    const after = plain.slice(match.index + name.length);
    const direct = /^\s*\(/.test(after) && !spreadsArguments(after.slice(after.indexOf("(") + 1));
    if (!direct) uses.push(plain.slice(Math.max(0, match.index - 20), match.index + name.length + 20).trim());
  }
  return uses;
}

/** Whether the arguments that open `code` (what follows a call's parenthesis) spread one of their own. */
function spreadsArguments(code: string): boolean {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && code.startsWith("...", i)) return true;
  }
  return false;
}

const SITES = "apps/sites/src";
const SHOP = `${SITES}/features/shop`;
const PLAY_SHOP = "apps/bevy-explorer/src/play/shell/shop";
const RAILS = "library/ui/apps/shop/checkout/purchase";

// Where the account confirms: each turns what its screen showed into a confirmed intent. The creators' orders are
// confirmed where they are built (sales.ts) and bound by the hook that signs them. Until the creators' pages build the
// intent from the form themselves, that intent mirrors the order's own params: it pins what is signed to them, not to
// what the screen showed.
const CONFIRMATION_POINTS: Record<string, { binds: string }> = {
  [`${SHOP}/seller/pages/TokenSell.tsx`]: { binds: `${SHOP}/seller/pages/TokenSell.tsx` },
  [`${SHOP}/seller/components/PrimaryListModal.tsx`]: { binds: `${SHOP}/seller/components/PrimaryListModal.tsx` },
  [`${SHOP}/seller/components/ImportListings.tsx`]: { binds: `${SHOP}/seller/components/ImportListings.tsx` },
  [`${SHOP}/market/components/OfferDialog.tsx`]: { binds: `${SHOP}/market/components/OfferDialog.tsx` },
  // An email account's offer on Ethereum: the token, the MANA and the date of the form it was sent from, which can't change
  // while it goes out, and an Estate's fingerprint as just read for the parcels on the page.
  [`${SHOP}/market/components/EthereumOffer.tsx`]: { binds: `${SHOP}/market/components/EthereumOffer.tsx` },
  [`${SHOP}/market/components/TransferDialog.tsx`]: { binds: `${SHOP}/market/components/TransferDialog.tsx` },
  [`${SITES}/data/lib/creators/sales.ts`]: { binds: `${SITES}/features/creators/hooks/useSales.ts` },
  ["apps/bevy-explorer/src/play/shell/gift/guard.ts"]: { binds: "apps/bevy-explorer/src/play/shell/gift/guard.ts" },
  // The purchases: the cart and Buy now (Confirm, Resume), Credits and MANA together on Buy now, a NAME, and the
  // in-world Shop's Credits and MANA purchases. Each builds its intent from the lines and offers its review showed.
  [`${SHOP}/checkout/useCheckout.ts`]: { binds: `${SHOP}/checkout/useCheckout.ts` },
  [`${SHOP}/detail/components/CombinedBuy.tsx`]: { binds: `${SHOP}/detail/components/CombinedBuy.tsx` },
  [`${SHOP}/names/NameBuyModal.tsx`]: { binds: `${SHOP}/names/NameBuyModal.tsx` },
  [`${PLAY_SHOP}/purchase.ts`]: { binds: `${PLAY_SHOP}/purchase.ts` },
  [`${PLAY_SHOP}/manaFlow.ts`]: { binds: `${PLAY_SHOP}/manaFlow.ts` },
  // An email account's purchase on Ethereum, paid from its own ETH and MANA: the review's Confirm, and the confirmation of
  // a moved fee, each build the intent from what the screen showed (`confirm`, `confirmFee`).
  [`${SHOP}/market/ethereum/purchase.ts`]: { binds: `${SHOP}/market/ethereum/purchase.ts` },
};

// Every way a trade, an NFT transfer or a purchase gets signed, with the only modules that may use it: a confirmation
// point, or a step between one and the builder that passes on the wallet it was given (the purchase rails sign with the
// `RailContext` provider their confirmation bound).
const SIGNERS: { name: string; definedIn: string | string[]; users: string[] }[] = [
  { name: "tradeTypedData", definedIn: `${SHOP}/market/lib/trades.ts`, users: [] },
  { name: "createManaListing", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/seller/pages/TokenSell.tsx`] },
  { name: "createUsdPeggedListing", definedIn: `${SHOP}/market/lib/trades.ts`, users: [] },
  {
    name: "createPrimaryUsdPeggedListing",
    definedIn: `${SHOP}/market/lib/trades.ts`,
    users: [`${SHOP}/seller/components/PrimaryListModal.tsx`, `${SHOP}/seller/lib/import.ts`],
  },
  { name: "importListing", definedIn: `${SHOP}/seller/lib/import.ts`, users: [`${SHOP}/seller/components/ImportListings.tsx`] },
  { name: "createBidTrade", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/market/components/EthereumOffer.tsx`, `${SHOP}/market/purchase/bids.ts`] },
  { name: "placeBid", definedIn: `${SHOP}/market/purchase/bids.ts`, users: [`${SHOP}/market/components/OfferDialog.tsx`] },
  { name: "transferItem", definedIn: `${SHOP}/market/purchase/transfer.ts`, users: [`${SHOP}/market/components/TransferDialog.tsx`] },
  { name: "tradeSigner", definedIn: `${SITES}/data/lib/creators/trades.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "sellItem", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "updatePrice", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "guardedGiftProvider", definedIn: "apps/bevy-explorer/src/play/shell/gift/guard.ts", users: ["apps/bevy-explorer/src/play/shell/gift/gifting.ts"] },
  // Its `confirm` and `confirmFee` send from an email account with no wallet window: only the dialog that shows what is sent
  // and its fee may call them. They are a purchase's, an offer's (its approval), an offer's cancel, and the approval of the
  // open offers again.
  {
    name: "useEthereumPurchase",
    definedIn: `${SHOP}/market/ethereum/useEthereumPurchase.ts`,
    users: [
      `${SHOP}/detail/components/EthereumPay.tsx`,
      `${SHOP}/market/components/CancelEthereumOffer.tsx`,
      `${SHOP}/market/components/EthereumOffer.tsx`,
      `${SHOP}/market/components/OffersApproval.tsx`,
    ],
  },
  // The calls that buy, and the useCredits around them. `encodeUseCredits` is the cart's (encoding.ts) and the NAME's
  // (names.ts); the checkout's fakes decode what the demo relays.
  { name: "wrapInUseCredits", definedIn: `${RAILS}/encoding.ts`, users: [] },
  { name: "encodeUseCredits", definedIn: [`${RAILS}/encoding.ts`, `${SHOP}/names/names.ts`], users: [`${RAILS}/credits.ts`, `${RAILS}/gasless.ts`, "library/ui/apps/shop/checkout/fakes.ts"] },
  { name: "encodeStoreBuy", definedIn: `${RAILS}/encoding.ts`, users: [`${RAILS}/mana.ts`] },
  { name: "encodeMarketplaceCall", definedIn: `${RAILS}/encoding.ts`, users: [`${RAILS}/mana.ts`, `${PLAY_SHOP}/manaPurchase.ts`] },
  { name: "buildAcceptCalldata", definedIn: `${RAILS}/encoding.ts`, users: [`${PLAY_SHOP}/purchase.ts`] },
  { name: "buildAcceptWithCouponCalldata", definedIn: `${RAILS}/encoding.ts`, users: [`${PLAY_SHOP}/purchase.ts`] },
  { name: "buildStoreBuyCalldata", definedIn: `${RAILS}/encoding.ts`, users: [`${PLAY_SHOP}/purchase.ts`] },
  { name: "buildUseCreditsArgs", definedIn: `${RAILS}/encoding.ts`, users: [`${RAILS}/credits.ts`] },
  { name: "buildStoreUseCreditsArgs", definedIn: `${RAILS}/encoding.ts`, users: [`${RAILS}/credits.ts`] },
  { name: "buildGroupUseCreditsArgs", definedIn: `${RAILS}/credits.ts`, users: [`${RAILS}/gasless.ts`, `${RAILS}/mana.ts`] },
  { name: "buildNameUseCreditsArgs", definedIn: `${SHOP}/names/names.ts`, users: [] },
  { name: "relayedUseCreditsSubmitter", definedIn: `${SHOP}/names/names.ts`, users: [`${SHOP}/names/NameBuyModal.tsx`] },
  // Unbound until the creators' pages confirm an intent: a publication paid with a credit (`isCreditedPublication`).
  { name: "buildUseCreditsCall", definedIn: `${SITES}/data/lib/creators/publishCollection.ts`, users: [] },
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
    for (const own of typeof definedIn === "string" ? [definedIn] : definedIn) expect(FILES.get(own), own).toMatch(new RegExp(`\\b${name}\\b`));
    expect(users(name, definedIn)).toEqual([...expected].sort());
  });

  it("build each purchase intent only at a purchase's confirmation point", () => {
    expect(users("purchaseIntent", `${RAILS}/intent.ts`)).toEqual([
      `${PLAY_SHOP}/manaFlow.ts`,
      `${PLAY_SHOP}/purchase.ts`,
      `${SHOP}/checkout/useCheckout.ts`,
      `${SHOP}/detail/components/CombinedBuy.tsx`,
    ]);
    // A publication's useCredits stays unbound only by its exact shape, read where the bound kinds are named.
    expect(users("isCreditedPublication", "library/shop/market/lib/purchaseIntent.ts")).toEqual(["library/shop/market/lib/signingIntent.ts"]);
  });

  it("register a bound entry only for the in-app wallet", () => {
    expect(users("registerBoundSigner", "library/shop/market/lib/intentProvider.ts")).toEqual([`${SITES}/data/lib/auth/shop-wallet.ts`]);
    expect(users("registerBoundSender", "library/shop/market/lib/intentProvider.ts")).toEqual([`${SITES}/data/lib/auth/shop-wallet.ts`]);
  });
  it("send an Ethereum purchase only through the in-app wallet's sender, built in one place", () => {
    expect(users("createEthereumSender", `${SHOP}/market/ethereum/sender.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    // Only the web Shop's host hands the in-app wallet a sender: the in-world Shop, /play and the creators' pages don't.
    expect(users("defaultEthereumSend", `${SHOP}/market/ethereum/defaultSender.ts`)).toEqual([`${SITES}/routes/shop/host.tsx`]);
    // The same for the one thing that wallet signs on Ethereum, an offer.
    expect(users("createOfferSigner", `${SHOP}/market/ethereum/offerSigner.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    expect(users("defaultEthereumOffer", `${SHOP}/market/ethereum/defaultSender.ts`)).toEqual([`${SITES}/routes/shop/host.tsx`]);
    expect(users("signWithInAppSession", `${SITES}/data/lib/auth/typed-data.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    expect(users("thirdwebSigner", `${SHOP}/market/ethereum/thirdweb.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    // Magic signs a step or an offer only there too, through the one wallet picked for it, never as a general provider.
    expect(users("magicSigner", `${SHOP}/market/ethereum/magic.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    expect(users("magicSignTypedData", `${SHOP}/market/ethereum/magic.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    expect(users("createWalletSigner", `${SHOP}/market/ethereum/wallets.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
    expect(users("createOfferSign", `${SHOP}/market/ethereum/wallets.ts`)).toEqual([`${SHOP}/market/ethereum/defaultSender.ts`]);
  });

  it("build a Magic client that can sign on Ethereum only in the Magic signer", () => {
    // What lets Magic sign on Ethereum is a client made on a network: only the Magic signer makes one, on Decentraland's
    // RPC for Magic, and that RPC is read nowhere else.
    const magicSession = `${SITES}/data/lib/auth/magic-session.ts`;
    expect(users("MAGIC_RPC", `${SHOP}/market/ethereum/magic.ts`)).toEqual([]);
    const networked = [...FILES].filter(([path, code]) => path !== magicSession && callsWithTwoArguments(code, "magicClient")).map(([path]) => path);
    expect(networked).toEqual([`${SHOP}/market/ethereum/magic.ts`]);
    // Every other client is made with the key alone. A new module that makes one is added here on purpose.
    const makers = users("magicClient", magicSession);
    expect(makers).toEqual([
      `${SITES}/data/lib/auth/typed-data.ts`,
      `${SITES}/features/account/DeleteMagicAccount.tsx`,
      `${SITES}/features/auth/login/magic.ts`,
      `${SHOP}/market/ethereum/magic.ts`,
      `${SITES}/routes/routes/auth.requests.$id.tsx`,
    ]);
    // Each of them only imports it and calls it by name, so that the check above sees every client it makes.
    expect(Object.fromEntries(makers.map((path) => [path, indirectUses(FILES.get(path)!, "magicClient")]))).toEqual(Object.fromEntries(makers.map((path) => [path, []])));
  });

  it("tell a client made by a direct call from one made some other way", () => {
    const imported = 'import { magicClient, markMagicSession } from "@/data/lib/auth/magic-session";\n';
    // As the modules allowed to make a client do.
    expect(indirectUses(`${imported}// a comment naming magicClient\nconst c = await magicClient(key);\n/* magicClient */`, "magicClient")).toEqual([]);
    expect(indirectUses(`${imported}const c = await magicClient(key, { rpcUrl, chainId });`, "magicClient")).toEqual([]);
    // A call through the module's namespace is a direct call by name, and the direct-call check sees it.
    expect(indirectUses(`${imported}const c = await session.magicClient(key);`, "magicClient")).toEqual([]);
    expect(callsWithTwoArguments("const c = await session.magicClient(key, network);", "magicClient")).toBe(true);
    // A spread inside an argument of its own is still a direct call.
    expect(indirectUses(`${imported}const c = await magicClient(pick(...keys), { ...network });`, "magicClient")).toEqual([]);
    // Ways to make one the direct-call check doesn't see.
    for (const code of [
      "const make = magicClient;\nconst c = make(key, network);",
      "const c = magicClient(...args);",
      "const c = magicClient(key, ...rest);",
      "const c = magicClient.call(null, key, network);",
      "const c = session[\"magicClient\"](key, network);",
      "const c = session.magicClient(...args);",
      "const c = magicClient(\n  key,\n  ...rest,\n);",
      "connectWith(magicClient);",
      "export { magicClient as connect };",
    ]) {
      expect(indirectUses(`${imported}${code}`, "magicClient"), code).not.toEqual([]);
    }
  });

  it("tell a client made on a network from one made with the key alone", () => {
    expect(callsWithTwoArguments("magicClient(key, { rpcUrl, chainId })", "magicClient")).toBe(true);
    expect(callsWithTwoArguments("magicClient(\n  key,\n  network,\n)", "magicClient")).toBe(true);
    expect(callsWithTwoArguments("magicClient(k(a, b)); magicClient(x, y)", "magicClient")).toBe(true);
    expect(callsWithTwoArguments("magicClient(magicApiKey())", "magicClient")).toBe(false);
    expect(callsWithTwoArguments("magicClient(pick([a, b], { c, d }))", "magicClient")).toBe(false);
    expect(callsWithTwoArguments("my_magicClient(a, b)", "magicClient")).toBe(false);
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
