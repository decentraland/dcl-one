// Who may confirm a signing intent, and who may sign a trade, an NFT transfer or a purchase
// (`@shop/market/lib/intentProvider`). The in-app wallet refuses those on a plain request, so a signer left off its
// confirmation would fail at runtime for email accounts; this test catches it first. A new call site fails here until it
// is added on purpose, with the confirmation it signs under.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseAst } from "vite";
import { describe, expect, it } from "vitest";

const REPO = join(__dirname, "../../../../../..");
const ROOTS = ["apps/sites/src", "apps/bevy-explorer/src/play", "library"];

/** A module's code only (`code`): imports, strings and comments don't sign anything. */
function codeOf(text: string): string {
  return text
    .replace(/^\s*(import|export)\s[^;]*?\sfrom\s+["'][^"']+["'];?/gm, "")
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""')
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

/** Each module's code (`codeOf`), and its source as written (`raw`). */
function sources(): { code: Map<string, string>; raw: Map<string, string> } {
  const found = new Map<string, string>();
  const raw = new Map<string, string>();
  for (const root of ROOTS) {
    for (const entry of readdirSync(join(REPO, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.(test|spec)\.tsx?$/.test(entry.name)) continue;
      const path = relative(REPO, join(entry.parentPath, entry.name));
      if (/(^|\/)(node_modules|test|tests|dist|build)\//.test(path) || /(^|\/)testing\.tsx?$/.test(path)) continue;
      const text = readFileSync(join(REPO, path), "utf8");
      raw.set(path, text);
      found.set(path, codeOf(text));
    }
  }
  return { code: found, raw };
}

const { code: FILES, raw: RAW } = sources();

/**
 * The names a module's imports and re-exports take from other modules, each by the name it has there: `{ name as other }`
 * gives `name`. Type-only ones included, as a type's use counts in the code too. Read through the module's syntax, so a
 * comment, a string or a module path names nothing.
 */
function importedNamesOf(text: string, tsx: boolean): Set<string> {
  const names = new Set<string>();
  for (const node of (parseAst(text, { lang: tsx ? "tsx" : "ts" }) as unknown as Node).body as Node[]) {
    if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers as Node[]) if (spec.type === "ImportSpecifier") names.add(nameOf(spec.imported)!);
    } else if (node.type === "ExportNamedDeclaration" && node.source) {
      for (const spec of node.specifiers as Node[]) names.add(nameOf(spec.local)!);
    }
  }
  return names;
}

const IMPORTED = new Map<string, Set<string>>();
const importedNames = (path: string): Set<string> => {
  if (!IMPORTED.has(path)) IMPORTED.set(path, importedNamesOf(RAW.get(path)!, path.endsWith(".tsx")));
  return IMPORTED.get(path)!;
};

/**
 * Whether a module uses `name`: its code (`codeOf`) names it, or one of its imports or re-exports takes it, under any name
 * (`importedNamesOf`, read only when its source names it at all).
 */
function moduleUses(name: string, code: string, raw: string, imported: () => Set<string>): boolean {
  const word = new RegExp(`\\b${name}\\b`);
  return word.test(code) || (word.test(raw) && imported().has(name));
}

/** The modules that use `name` (`moduleUses`), its own modules (where it is defined: two may share a name) left out. */
function users(name: string, definedIn: string | readonly string[]): string[] {
  const own = typeof definedIn === "string" ? [definedIn] : definedIn;
  return [...FILES]
    .filter(([path, code]) => !own.includes(path) && moduleUses(name, code, RAW.get(path)!, () => importedNames(path)))
    .map(([path]) => path)
    .sort();
}

// A Magic client made on a network can sign on Ethereum (`magicClient(key, network)`): who makes one is read from each
// module's source as written, through its syntax, since the code `users` reads has lost its imports and strings.
const MAGIC_SESSION = /(^|\/)magic-session(\.[cm]?[jt]sx?)?$/;
const MAKER = "magicClient";

type Node = { type: string; [field: string]: unknown };
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && typeof (value as Node).type === "string";
const nameOf = (node: unknown): string | undefined =>
  !isNode(node) ? undefined : node.type === "Identifier" ? (node.name as string) : node.type === "Literal" ? String(node.value) : undefined;
/** A module path written as a literal: a string, or a template with no substitutions; `undefined` for a computed one. */
const staticPath = (source: unknown): string | undefined => {
  if (!isNode(source)) return undefined;
  if (source.type === "Literal") return String(source.value);
  if (source.type !== "TemplateLiteral" || (source.expressions as Node[]).length > 0) return undefined;
  return ((source.quasis as Node[])[0]!.value as { cooked?: string }).cooked;
};
const fromSession = (node: Node) => MAGIC_SESSION.test(staticPath(node.source) ?? "");
/** The text a node is written with, for a report. */
const textOf = (code: string, node: Node) => code.slice(node.start as number, node.end as number).replace(/\s+/g, " ").slice(0, 80);
// The TypeScript nodes that hold code that runs (expressions, parameter properties, enums, namespaces, `export =`, and
// `import a = b.c`, whose name is a value's); every other TS node is a type, which makes no client.
const TS_EXPRESSIONS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSParameterProperty",
  "TSEnumDeclaration",
  "TSEnumBody",
  "TSEnumMember",
  "TSModuleDeclaration",
  "TSModuleBlock",
  "TSExportAssignment",
  "TSImportEqualsDeclaration",
  "TSQualifiedName",
]);

/**
 * How a module makes Magic clients, or `null` when it reaches no `magicClient`: `networked`, whether it calls it with a
 * second argument (on a network); `indirect`, a call that spreads its arguments and every other way it names it, as
 * written: a renamed import, a re-export, the module object handed on or read by a computed key, the function held, handed
 * on or called through `.call`, its name as a string, a dynamic import that keeps the module. Only a call by its own name (or through
 * the module's namespace, by name), with its arguments written out, is a call this check can count.
 */
function magicClientUse(path: string, code: string): { networked: boolean; indirect: string[] } | null {
  if (!code.includes(MAKER) && !code.includes("magic-session")) return null;
  const program = parseAst(code, { lang: path.endsWith(".tsx") ? "tsx" : "ts" }) as unknown as Node;
  const locals = new Set<string>();
  const modules = new Set<string>();
  let reaches = false;
  let networked = false;
  const indirect: string[] = [];
  const flag = (node: Node, why: string) => {
    reaches = true;
    indirect.push(`${why}: ${textOf(code, node)}`);
  };
  const call = (callee: Node, parent: Node | undefined, field: string | undefined) => {
    reaches = true;
    if (parent?.type !== "CallExpression" || field !== "callee") return flag(callee, "held or handed on");
    const args = parent.arguments as Node[];
    if (args.some((arg) => arg.type === "SpreadElement")) return flag(parent, "arguments spread");
    if (args.length >= 2) networked = true;
  };
  // The imports first: what the module calls the function, and its namespace (`import kept = require(...)` is one too).
  for (const top of program.body as Node[]) {
    // `export import kept = require(...)` comes inside its export, and hands the whole module on.
    const node = top.type === "ExportNamedDeclaration" && isNode(top.declaration) ? top.declaration : top;
    const reference = node.type === "TSImportEqualsDeclaration" && node.importKind !== "type" && isNode(node.moduleReference) ? node.moduleReference : undefined;
    if (reference?.type === "TSExternalModuleReference" && MAGIC_SESSION.test(staticPath(reference.expression) ?? "")) {
      modules.add(nameOf(node.id)!);
      if (node !== top) flag(top, "re-export");
    }
    if (node.type !== "ImportDeclaration" || !fromSession(node) || node.importKind === "type") continue;
    for (const spec of node.specifiers as Node[]) {
      if (spec.type === "ImportNamespaceSpecifier" || spec.type === "ImportDefaultSpecifier") modules.add(nameOf(spec.local)!);
      else if (nameOf(spec.imported) === MAKER && spec.importKind !== "type") {
        locals.add(nameOf(spec.local)!);
        if (nameOf(spec.local) !== MAKER) flag(spec, "renamed import");
      }
    }
  }
  const visit = (node: Node, ancestors: Node[], field?: string) => {
    const parent = ancestors.at(-1);
    switch (node.type) {
      case "ImportDeclaration":
        return;
      case "TSImportEqualsDeclaration":
        // A module it requires was read with the imports; a name it aliases (`import make = session.magicClient`) is read below.
        if (node.importKind === "type" || (isNode(node.moduleReference) && node.moduleReference.type === "TSExternalModuleReference")) return;
        break;
      case "ExportNamedDeclaration":
        if (fromSession(node) && (node.specifiers as Node[]).some((spec) => nameOf(spec.local) === MAKER)) flag(node, "re-export");
        break;
      case "ExportAllDeclaration":
        if (fromSession(node)) flag(node, "re-export");
        return;
      case "ImportExpression": {
        if (!fromSession(node)) break;
        // Only a module taken apart as it arrives, into names that aren't `magicClient`, is one the check can follow.
        const pattern = destructured(node, ancestors);
        if (!pattern || pattern.some((key) => key === undefined || key === MAKER)) flag(node, "dynamic import");
        break;
      }
      case "Literal":
      case "TemplateLiteral": {
        const text = node.type === "Literal" ? node.value : (node.quasis as Node[]).length === 1 ? ((node.quasis as Node[])[0]!.value as { cooked?: string }).cooked : undefined;
        if (text === MAKER) flag(node, "named by a string");
        break;
      }
      case "Identifier": {
        const name = node.name as string;
        if (ancestors.some((a) => a.type.startsWith("TS") && !TS_EXPRESSIONS.has(a.type))) return;
        if (parent?.type === "MemberExpression" && field === "property" && !parent.computed) return;
        if (parent?.type === "Property" && field === "key" && !parent.computed) return;
        if (locals.has(name)) call(node, parent, field);
        else if (modules.has(name)) {
          // The module object: only a read of one of its functions by name.
          if (parent?.type !== "MemberExpression" || field !== "object") return flag(parent ?? node, "the module handed on");
          if (parent.computed) return flag(parent, "the module read by a computed key");
          if (nameOf(parent.property) === MAKER) call(parent, ancestors.at(-2), fieldOf(ancestors.at(-2), parent));
        }
        return;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child, [...ancestors, node], key);
    }
  };
  visit(program, []);
  return reaches ? { networked, indirect } : null;
}

/** The field of `parent` that holds `child`. */
function fieldOf(parent: Node | undefined, child: Node): string | undefined {
  if (!parent) return undefined;
  return Object.entries(parent).find(([, value]) => value === child || (Array.isArray(value) && value.includes(child)))?.[0];
}

/**
 * The names a dynamic import is taken apart into as it arrives (`import(...).then(({ a }) => ...)`, `const { a } = await
 * import(...)`), `undefined` for a computed or rest one; `null` when the module is kept whole.
 */
function destructured(node: Node, ancestors: Node[]): (string | undefined)[] | null {
  const [parent, grand] = [ancestors.at(-1), ancestors.at(-2)];
  let pattern: unknown;
  if (parent?.type === "MemberExpression" && parent.object === node && nameOf(parent.property) === "then" && grand?.type === "CallExpression" && grand.callee === parent) {
    const handler = (grand.arguments as Node[])[0];
    pattern = handler && /FunctionExpression$/.test(handler.type) ? (handler.params as Node[])[0] : undefined;
  } else if (parent?.type === "AwaitExpression" && grand?.type === "VariableDeclarator" && grand.init === parent) pattern = grand.id;
  if (!isNode(pattern) || pattern.type !== "ObjectPattern") return null;
  return (pattern.properties as Node[]).map((prop) => (prop.type === "Property" && !prop.computed ? nameOf(prop.key) : undefined));
}

/** Each module that reaches `magicClient`, with how (`magicClientUse`), from sources as written. */
function magicClientMakers(raw: Map<string, string>, definedIn: string): Map<string, { networked: boolean; indirect: string[] }> {
  const makers = new Map<string, { networked: boolean; indirect: string[] }>();
  for (const [path, code] of raw) {
    if (path === definedIn) continue;
    const use = magicClientUse(path, code);
    if (use) makers.set(path, use);
  }
  return makers;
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
  // Taking one's own listing down: for an email account, the trade read on the press and matched to the listing its list
  // shows, bound to the removal it reviewed (`resaleAuthority.ts`).
  [`${SHOP}/seller/components/RemoveListingModal.tsx`]: { binds: `${SHOP}/seller/components/RemoveListingModal.tsx` },
  // Taking one's own item off sale, or replacing its price, on its page: the trade read and matched to that item as the
  // dialog opened, and no other.
  [`${SHOP}/seller/components/itemListingRemoval.tsx`]: { binds: `${SHOP}/seller/components/itemListingRemoval.tsx` },
  [`${SHOP}/market/components/OfferDialog.tsx`]: { binds: `${SHOP}/market/components/OfferDialog.tsx` },
  // Cancelling one's own offer: the trade read and matched to the row as the dialog opened, and no other.
  [`${SHOP}/market/components/CancelOfferDialog.tsx`]: { binds: `${SHOP}/market/components/CancelOfferDialog.tsx` },
  // An email account's offer on Ethereum: the token, the MANA and the date of the form it was sent from, which can't change
  // while it goes out, and an Estate's fingerprint as just read for the parcels on the page.
  [`${SHOP}/market/components/EthereumOffer.tsx`]: { binds: `${SHOP}/market/components/EthereumOffer.tsx` },
  // An email account's listing on Ethereum: the token, the MANA and the date of the review it was pressed on.
  [`${SHOP}/seller/components/SellOnEthereum.tsx`]: { binds: `${SHOP}/seller/components/SellOnEthereum.tsx` },
  // An email account's LAND for rent: the price a day, the periods and the date of the review it was pressed on, and the
  // indexes read on that press.
  [`${SHOP}/land/RentOnEthereum.tsx`]: { binds: `${SHOP}/land/RentOnEthereum.tsx` },
  [`${SHOP}/market/components/TransferDialog.tsx`]: { binds: `${SHOP}/market/components/TransferDialog.tsx` },
  // Accepting a signed offer: the marketplace's permission over its collection, for the marketplace the confirmed offer
  // names, once the trade read on the confirming press matches it (TokenSell confirms a listing's own permission).
  [`${SHOP}/market/purchase/bids.ts`]: { binds: `${SHOP}/market/purchase/bids.ts` },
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
  { name: "createManaListing", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/seller/components/SellOnEthereum.tsx`, `${SHOP}/seller/pages/TokenSell.tsx`] },
  { name: "signRental", definedIn: `${SHOP}/land/rentals.ts`, users: [`${SHOP}/land/RentOnEthereum.tsx`] },
  {
    name: "createPrimaryUsdPeggedListing",
    definedIn: `${SHOP}/market/lib/trades.ts`,
    users: [`${SHOP}/seller/components/PrimaryListModal.tsx`, `${SHOP}/seller/lib/import.ts`],
  },
  { name: "importListing", definedIn: `${SHOP}/seller/lib/import.ts`, users: [`${SHOP}/seller/components/ImportListings.tsx`] },
  { name: "createBidTrade", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/market/components/EthereumOffer.tsx`, `${SHOP}/market/purchase/bids.ts`] },
  { name: "placeBid", definedIn: `${SHOP}/market/purchase/bids.ts`, users: [`${SHOP}/market/components/OfferDialog.tsx`] },
  // A signed trade's cancellation: an email account's in-app signer cancels only the one its screen confirmed
  // (`tradeCancel`), read and matched before it confirmed.
  {
    name: "cancelTrade",
    definedIn: `${SHOP}/market/lib/trades.ts`,
    users: [
      `${SHOP}/market/purchase/bids.ts`,
      `${SHOP}/seller/components/itemListingRemoval.tsx`,
      `${SHOP}/seller/components/RemoveListingModal.tsx`,
      `${SHOP}/seller/lib/import.ts`,
      `${SHOP}/seller/pages/TokenSell.tsx`,
    ],
  },
  // An on-chain order's cancellation through the relay (`orderCancel`): only as a step of the removal or the price change
  // its screen reviewed.
  { name: "relayCancelOrder", definedIn: `${SHOP}/market/purchase/executeOrder.ts`, users: [`${SHOP}/seller/components/listingCancellation.tsx`] },
  { name: "removeOrderOnce", definedIn: `${SHOP}/seller/components/listingCancellation.tsx`, users: [`${SHOP}/seller/components/RemoveListingModal.tsx`, `${SHOP}/seller/pages/TokenSell.tsx`] },
  // The marketplace's permission over a whole collection, asked with the listing or acceptance it is for: only the screens
  // that confirm one (`operatorGrant`) may ask it.
  { name: "ensureApproval", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/seller/pages/TokenSell.tsx`, `${SHOP}/market/purchase/bids.ts`] },
  // An email account's acceptance of a signed offer, sent by the relay: only for the offer its dialog prepared and reviewed.
  { name: "relayAcceptTrade", definedIn: `${SHOP}/market/lib/trades.ts`, users: [`${SHOP}/market/purchase/bids.ts`] },
  { name: "acceptPreparedOffer", definedIn: `${SHOP}/market/purchase/bids.ts`, users: [`${SHOP}/market/components/AcceptOfferDialog.tsx`] },
  { name: "transferItem", definedIn: `${SHOP}/market/purchase/transfer.ts`, users: [`${SHOP}/market/components/TransferDialog.tsx`] },
  { name: "tradeSigner", definedIn: `${SITES}/data/lib/creators/trades.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "sellItem", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "updatePrice", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "removeListing", definedIn: `${SITES}/data/lib/creators/sales.ts`, users: [`${SITES}/features/creators/hooks/useSales.ts`] },
  { name: "guardedGiftProvider", definedIn: "apps/bevy-explorer/src/play/shell/gift/guard.ts", users: ["apps/bevy-explorer/src/play/shell/gift/gifting.ts"] },
  // Its `confirm` and `confirmFee` send from an email account with no wallet window: only the dialog that shows what is sent
  // and its fee may call them. They are a purchase's, an offer's (its approval), an offer's cancel, the approval of the
  // open offers again, an action's, whose screens share one hook, a transfer's (its review, after the transfer dialog's
  // address step), and a rent's (its review, after the rent page's period).
  // `BoughtName` shows no review of its own: it sends a bought NAME's last step, taking over its ENS record, which the
  // purchase's review listed. Once per confirmed purchase, with the wallet that confirmed it and up to the fee confirmed.
  {
    name: "useEthereumPurchase",
    definedIn: `${SHOP}/market/ethereum/useEthereumPurchase.ts`,
    users: [
      `${SHOP}/detail/components/BoughtName.tsx`,
      `${SHOP}/detail/components/EthereumPay.tsx`,
      `${SHOP}/land/EthereumRent.tsx`,
      `${SHOP}/market/components/CancelEthereumOffer.tsx`,
      `${SHOP}/market/components/EthereumOffer.tsx`,
      `${SHOP}/market/components/EthereumTransfer.tsx`,
      `${SHOP}/market/components/OffersApproval.tsx`,
      `${SHOP}/market/components/useEthereumAction.tsx`,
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
  { name: "buildGroupUseCreditsArgs", definedIn: `${RAILS}/credits.ts`, users: [`${RAILS}/executor.ts`, `${RAILS}/gasless.ts`, `${RAILS}/mana.ts`] },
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

  describe("read a module's uses", () => {
    const uses = (text: string) => moduleUses("createManaListing", codeOf(text), text, () => importedNamesOf(text, false));

    it.each([
      ["a call", "await createManaListing(args);"],
      ["a renamed import", 'import { createManaListing as list } from "@shop/market/lib/trades";\nawait list(args);'],
      ["a renamed import among others, over lines", 'import {\n  ensureApproval,\n  createManaListing as list,\n} from "./trades";\nawait list(args);'],
      ["a renamed type-only import", 'import type { createManaListing as Make } from "./trades";\ntype Again = typeof Make;'],
      ["a renamed re-export", 'export { createManaListing as list } from "@shop/market/lib/trades";'],
      ["a re-export by its name", 'export { createManaListing } from "@shop/market/lib/trades";'],
    ])("count %s", (_, text) => {
      expect(uses(text)).toBe(true);
    });

    it.each([
      ["a module path", 'import { listing } from "./createManaListing";\nawait listing(args);'],
      ["a side-effect import's path, without a semicolon, before an import", 'import "./createManaListing"\nimport { listing } from "./trades";\nawait listing(args);'],
      ["a comment inside an import", 'import { /* createManaListing */ listing } from "./trades";\nawait listing(args);'],
      ["an import inside a comment", '/*\nimport { createManaListing as list } from "./trades";\n*/'],
      ["a string", 'const label = "createManaListing";'],
      ["a comment", "// createManaListing(args)\n/* createManaListing */"],
    ])("count nothing in %s", (_, text) => {
      expect(uses(text)).toBe(false);
    });

    // A module's own definition and its wallet binding are read from its code alone.
    it.each([
      ["an import", 'import { createManaListing, intentProvider } from "./trades";'],
      ["a re-export", 'export { createManaListing, intentProvider } from "./trades";'],
      ["a comment inside an import", 'import { /* createManaListing intentProvider( */ listing } from "./trades";'],
    ])("find neither a definition nor a call in %s", (_, text) => {
      expect(codeOf(text)).not.toMatch(/\bcreateManaListing\b|\bintentProvider\(/);
    });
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
    // The same for what that wallet signs on Ethereum, an offer or a listing.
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

  const MAGIC_SESSION_MODULE = `${SITES}/data/lib/auth/magic-session.ts`;
  const MAGIC_MAKERS = [
    `${SITES}/data/lib/auth/typed-data.ts`,
    `${SITES}/features/account/DeleteMagicAccount.tsx`,
    `${SITES}/features/auth/login/magic.ts`,
    `${SHOP}/market/ethereum/magic.ts`,
    `${SITES}/routes/routes/auth.requests.$id.tsx`,
  ];

  it("build a Magic client that can sign on Ethereum only in the Magic signer", () => {
    // What lets Magic sign on Ethereum is a client made on a network: only the Magic signer makes one, on Decentraland's
    // RPC for Magic, and that RPC is read nowhere else.
    expect(users("MAGIC_RPC", `${SHOP}/market/ethereum/magic.ts`)).toEqual([]);
    const makers = magicClientMakers(RAW, MAGIC_SESSION_MODULE);
    expect([...makers].filter(([, use]) => use.networked).map(([path]) => path)).toEqual([`${SHOP}/market/ethereum/magic.ts`]);
    // Every other client is made with the key alone. A new module that makes one is added here on purpose. Any module that
    // names the function, however it reaches it, is one of them: a floor under forms the reading above doesn't model.
    expect(users(MAKER, MAGIC_SESSION_MODULE)).toEqual([...MAGIC_MAKERS].sort());
    expect([...makers.keys()].sort()).toEqual([...MAGIC_MAKERS].sort());
    // Each of them imports it by its name and calls it by that name, so that the check above sees every client it makes.
    expect(Object.fromEntries([...makers].map(([path, use]) => [path, use.indirect]))).toEqual(Object.fromEntries(MAGIC_MAKERS.map((path) => [path, []])));
  });

  describe("reading who makes a Magic client", () => {
    const TYPED_DATA = `${SITES}/data/lib/auth/typed-data.ts`;
    /** The decision on the real sources, with `added` written into typed-data.ts, an allowed maker, past its own code. */
    const withTypedData = (added: string) => magicClientMakers(new Map([...RAW, [TYPED_DATA, `${RAW.get(TYPED_DATA)}\n${added}\n`]]), MAGIC_SESSION_MODULE);
    const IMPORT = (what: string) => `import { ${what} } from "./magic-session";\n`;
    const NAMESPACE = 'import * as session from "./magic-session";\n';

    it("reads typed-data.ts's own client as a direct call with the key alone", () => {
      expect(RAW.get(TYPED_DATA)).toMatch(/\bmagicClient\(/);
      expect(withTypedData("")).toEqual(magicClientMakers(RAW, MAGIC_SESSION_MODULE));
      expect(withTypedData("").get(TYPED_DATA)).toEqual({ networked: false, indirect: [] });
    });

    it.each([
      ["a comment", "// magicClient(key, network)\n/* magicClient */"],
      ["another call by the key", "const again = await magicClient(key);"],
      ["a spread inside an argument of its own", "const again = await magicClient(pick(...keys));"],
      ["a type", "type Client = Awaited<ReturnType<typeof magicClient>>;"],
      ["a property of another object by that name", "const again = other.magicClient;"],
      ["a dynamic import taken apart into other names", 'void import("./magic-session").then(({ endMagicSession }) => endMagicSession());'],
      ["a dynamic import by a template path taken apart into other names", "void import(`./magic-session`).then(({ endMagicSession }) => endMagicSession());"],
      ["a namespace's other function", `${NAMESPACE}session.magicSessionMark();`],
      ["a namespace's call by the key", `${NAMESPACE}const again = await session.magicClient(key);`],
      ["a renamed type-only import", 'import type { magicClient as Make } from "./magic-session";\ntype Again = typeof Make;'],
      ["a type read through the namespace", `${NAMESPACE}type Kept = session.MagicSession;`],
      ["a required module's other function", 'import kept = require("./magic-session");\nkept.magicSessionMark();'],
    ])("sees nothing new in %s", (_, added) => {
      expect(withTypedData(added).get(TYPED_DATA)).toEqual({ networked: false, indirect: [] });
    });

    it.each([
      ["a call on a network", "const c = await magicClient(key, network);"],
      ["a namespace's call on a network", `${NAMESPACE}const c = await session.magicClient(key, network);`],
      ["a parameter property's default", "class Holder {\n  constructor(private readonly c = magicClient(key, network)) {}\n}"],
      ["a namespace's member", "namespace Clients {\n  export const c = magicClient(key, network);\n}"],
      ["an enum member's initializer", "enum Clients {\n  C = magicClient(key, network) as never,\n}"],
      ["an `export =`", "export = magicClient(key, network);"],
      ["a required module's call on a network", 'import kept = require("./magic-session");\nconst c = kept.magicClient(key, network);'],
    ])("sees %s as a networked client", (_, added) => {
      expect(withTypedData(added).get(TYPED_DATA)).toEqual({ networked: true, indirect: [] });
    });

    it("follows a networked call through an exported require of the module", () => {
      const added = 'export import kept = require("./magic-session");\nconst c = kept.magicClient(key, network);';
      expect(withTypedData(added).get(TYPED_DATA)?.networked).toBe(true);
    });

    it.each([
      ["a renamed import", `${IMPORT("magicClient as make")}const c = make(key, network);`],
      ["a renamed import, called by the key alone", `${IMPORT("magicClient as make")}const c = make(key);`],
      ["a named re-export", 'export { magicClient } from "./magic-session";'],
      ["a renamed re-export", 'export { magicClient as connect } from "@/data/lib/auth/magic-session";'],
      ["a re-export of the whole module", 'export * from "./magic-session";'],
      ["an exported require of the module", 'export import kept = require("./magic-session");'],
      ["an exported require of the module, called on a network", 'export import kept = require("./magic-session");\nconst c = kept.magicClient(key, network);'],
      ["a local export", "export { magicClient as connect };"],
      ["an alias", "const make = magicClient;\nconst c = make(key, network);"],
      ["an import alias", "import make = magicClient;\nconst c = make(key, network);"],
      ["an import alias of the namespace's function", `${NAMESPACE}import make = session.magicClient;\nconst c = make(key, network);`],
      ["a spread", "const c = magicClient(...args);"],
      ["a spread after the key", "const c = magicClient(\n  key,\n  ...rest,\n);"],
      [".call", "const c = magicClient.call(null, key, network);"],
      ["a reference handed on", "connectWith(magicClient);"],
      ["an object holding it", "const kit = { magicClient };"],
      ["a cast", "const c = (magicClient as unknown as Make)(key, network);"],
      ["the function as a computed key", "const c = registry[magicClient];"],
      ["a literal key on the namespace", `${NAMESPACE}const c = session["magicClient"](key, network);`],
      ["a template key on the namespace", `${NAMESPACE}const c = session[\`magicClient\`](key, network);`],
      ["a computed key on the namespace", `${NAMESPACE}const c = session[pick](key, network);`],
      ["the namespace handed on", `${NAMESPACE}connectWith(session);`],
      ["a namespace's spread", `${NAMESPACE}const c = session.magicClient(...args);`],
      ["its name as a string", 'const c = Reflect.get(kit, "magicClient")(key, network);'],
      ["a dynamic import kept whole", 'const kept = await import("./magic-session");\nconst c = kept.magicClient(key, network);'],
      ["a dynamic import taken apart into it", 'const { magicClient: make } = await import("./magic-session");'],
      ["a dynamic import's handler taken apart into it", 'void import("./magic-session").then(({ magicClient }) => magicClient(key, network));'],
      ["a dynamic import by a template path, kept whole", "const kept = await import(`./magic-session`);\nconst c = kept.magicClient(key, network);"],
      ["a dynamic import by a template path, taken apart into it", "const { magicClient: make } = await import(`./magic-session`);"],
    ])("flags %s, past the module's own direct call", (_, added) => {
      expect(withTypedData(added).get(TYPED_DATA)?.indirect.length).toBeGreaterThan(0);
    });

    // A module that doesn't import the function can still hand it on.
    it.each([
      ["a named re-export", 'export { magicClient } from "./magic-session";'],
      ["a renamed re-export", 'export { magicClient as connect } from "@/data/lib/auth/magic-session";'],
      ["a re-export of the whole module", 'export * from "../../data/lib/auth/magic-session";'],
    ])("flags %s from a module that doesn't import it", (_, code) => {
      const raw = new Map([...RAW, [`${SITES}/features/example/connect.ts`, `${code}\n`]]);
      expect(magicClientMakers(raw, MAGIC_SESSION_MODULE).get(`${SITES}/features/example/connect.ts`)?.indirect.length).toBeGreaterThan(0);
    });

    it("lists a new module that makes a client, even by the key alone and by its name", () => {
      const raw = new Map([...RAW, [`${SITES}/features/example/connect.ts`, `${IMPORT("magicClient")}export const connect = () => magicClient(key);\n`]]);
      expect([...magicClientMakers(raw, MAGIC_SESSION_MODULE).keys()]).toContain(`${SITES}/features/example/connect.ts`);
    });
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
