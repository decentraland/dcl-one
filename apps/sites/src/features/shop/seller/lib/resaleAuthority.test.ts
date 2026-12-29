import { encodeFunctionData, erc721Abi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags, refreshRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { COLLECTION_V2_ABI, deployedOffChainMarketplaces, latestOffChainMarketplace, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI, orderBook, orderMarketplaces, type ContractData } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider, type ConfirmedIntent } from "@shop/market/lib/intentProvider";
import type { SigningIntent } from "@shop/market/lib/signingIntent";

import { markMagicSession } from "@/data/lib/auth/magic-session";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";

import { onChainTrade, tradeTypedData, type Trade } from "../../market/lib/trades";
import { fakeChain } from "../../market/testing";
import { forResale, resaleEnded, resaleHolds, reviewResale, webShopResale, type ResaleReview } from "./resaleAuthority";

const magic = vi.hoisted(() => ({ isLoggedIn: vi.fn(), request: vi.fn() }));
vi.mock("magic-sdk", () => ({
  Magic: class {
    user = { isLoggedIn: magic.isLoggedIn };
    rpcProvider = { request: magic.request };
  },
}));
vi.mock("@magic-ext/oauth2", () => ({ OAuthExtension: class {} }));

const factory = vi.hoisted(() => ({ isDecentralandCollection: vi.fn(async (..._: unknown[]) => true) }));
vi.mock("@/data/lib/creators/chain/collectionFactories", () => ({ isDecentralandCollection: factory.isDecentralandCollection, trustedRpc: () => async () => "0x" }));

const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const ACCOUNT = owner.address.toLowerCase();
const COLLECTION = "0x00000000000000000000000000000000000000c0";
const CHAIN_ID = 137;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22);
const LATER = NOW + 7 * DAY;
const PRICE = 10n * 10n ** 18n;
const NEW_PRICE = 12n * 10n ** 18n;
const MARKET = latestOffChainMarketplace(CHAIN_ID);
const OLDER = deployedOffChainMarketplaces(CHAIN_ID).find((m) => m.address !== MARKET.address)!;
const MANA = manaToken(CHAIN_ID).address;
const SALT = `0x${CHAIN_ID.toString(16).padStart(64, "0")}`;
const FLAG = "dapps-shop-email-trading";

function fakeLocalStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear() };
}

/** The listing on sale, signed by `signer` on `venue`. */
async function listing(venue: ContractData = MARKET, signer = owner, tokenId = "42", salt = "5a", assetType: 1 | 2 = 1): Promise<Trade> {
  const trade = {
    signer: ACCOUNT,
    network: "MATIC",
    chainId: CHAIN_ID,
    type: "public_nft_order",
    checks: { uses: 1, expiration: LATER, effective: NOW - DAY, salt: `0x${salt.repeat(32)}`, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
    sent: [{ assetType: 3, contractAddress: COLLECTION, tokenId, extra: "" }],
    received: [{ assetType, contractAddress: MANA, amount: PRICE.toString(), extra: "", beneficiary: ACCOUNT }],
  } as const;
  const signature = await signer.signTypedData(tradeTypedData({ ...trade, checks: { ...trade.checks, externalChecks: [] }, sent: [...trade.sent], received: [...trade.received] }, venue) as Parameters<typeof owner.signTypedData>[0]);
  return { ...trade, checks: { ...trade.checks, externalChecks: [] }, sent: [...trade.sent], received: [...trade.received], signature, id: "trade-1", contract: venue.address };
}

const venueDomain = (venue: ContractData) => ({ name: venue.name, version: venue.version, verifyingContract: venue.address });
const metaTx = (domain: { name: string; version: string; verifyingContract: string }, field: "functionData" | "functionSignature", data: string) => ({
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "verifyingContract", type: "address" },
      { name: "salt", type: "bytes32" },
    ],
    MetaTransaction: [
      { name: "nonce", type: "uint256" },
      { name: "from", type: "address" },
      { name: field, type: "bytes" },
    ],
  },
  domain: { ...domain, salt: SALT },
  primaryType: "MetaTransaction",
  message: { nonce: "0", from: ACCOUNT, [field]: data },
});

const grantOf = (operator = MARKET.address) => ({
  intent: { kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN_ID, registry: COLLECTION, operator } as const,
  typed: metaTx({ name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION }, "functionSignature", encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [operator as `0x${string}`, true] })),
});

const cancelOf = (old: Trade, venue: ContractData = MARKET) => {
  const trade = onChainTrade(old, ACCOUNT);
  return {
    intent: { kind: "tradeCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: venue.address, trade } as const,
    typed: metaTx(venueDomain(venue), "functionData", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[trade]] })),
  };
};

const listOf = (o: { venue?: ContractData; price?: bigint; uses?: number; tokenId?: string; expiresAtMs?: number; beneficiary?: string } = {}) => {
  const expiresAtMs = o.expiresAtMs ?? LATER;
  const trade = {
    signer: ACCOUNT,
    network: "MATIC",
    chainId: CHAIN_ID,
    type: "public_nft_order",
    checks: { uses: o.uses ?? 1, expiration: expiresAtMs, effective: NOW, salt: `0x${"7b".repeat(32)}`, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
    sent: [{ assetType: 3, contractAddress: COLLECTION, tokenId: o.tokenId ?? "42", extra: "" }],
    received: [{ assetType: 1, contractAddress: MANA, amount: (o.price ?? NEW_PRICE).toString(), extra: "", beneficiary: o.beneficiary ?? ACCOUNT }],
  } as const;
  return {
    intent: {
      kind: "listing",
      account: ACCOUNT,
      chainId: CHAIN_ID,
      asset: { kind: "token", contract: COLLECTION, tokenId: BigInt(o.tokenId ?? "42") },
      price: { kind: "mana", wei: o.price ?? NEW_PRICE },
      beneficiary: o.beneficiary ?? ACCOUNT,
      uses: o.uses ?? 1,
      expiresAtMs,
    } as const,
    typed: tradeTypedData({ ...trade, signature: "", checks: { ...trade.checks, externalChecks: [] }, sent: [...trade.sent], received: [...trade.received] } as never, o.venue ?? MARKET),
  };
};

/** `old` as its screen read it before the press. */
const reviewedOf = (old: Trade) => ({
  venue: old.contract,
  priceWei: PRICE,
  usdPegged: false,
  expiration: onChainTrade(old, ACCOUNT).checks.expiration,
  cancellation: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[onChainTrade(old, ACCOUNT)]] }),
});

const BOOKS = orderMarketplaces(CHAIN_ID).map((address) => orderBook(CHAIN_ID, address)!);
const ORDER_ID = `0x${"c1".repeat(32)}` as const;
const UNTIL = BigInt(LATER / 1000);
/** The step that takes token 42's order down from `book`. */
const cancelOrderOf = (book: ContractData, tokenId = 42n) => ({
  intent: { kind: "orderCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: book.address, contract: COLLECTION, tokenId } as const,
  typed: metaTx(venueDomain(book), "functionSignature", encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [COLLECTION, tokenId] })),
});
/** That order as its screen read it before the press. */
const reviewedOrder = (book: ContractData) => ({
  venue: book.address,
  order: ORDER_ID,
  priceWei: PRICE,
  usdPegged: false,
  expiration: UNTIL,
  cancellation: encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [COLLECTION, 42n] }),
});

/** The review an edit of the price shows: the listing it replaces, the new terms, the permission disclosed. */
const editReview = (old: Trade, over: Partial<ResaleReview> = {}): ResaleReview => ({
  op: "editPrice",
  account: ACCOUNT,
  chainId: CHAIN_ID,
  contract: COLLECTION,
  tokenId: 42n,
  disclosed: true,
  current: reviewedOf(old),
  next: { priceWei: NEW_PRICE, expiresAtMs: LATER },
  ...over,
});

const WALLETS = ["thirdweb", "magic"] as const;
type Wallet = (typeof WALLETS)[number];

/** Signs the account in with `wallet`, and answers what its signer was asked to sign. */
function signIn(wallet: Wallet, token = "example-session-1"): { signed: () => number } {
  if (wallet === "thirdweb") {
    setThirdwebSession({ token, address: ACCOUNT });
    const proxy = vi.fn(async () => new Response(JSON.stringify({ signature: "0x1234" })));
    vi.stubGlobal("fetch", proxy);
    return { signed: () => proxy.mock.calls.length };
  }
  setThirdwebSession(null);
  recordSignIn(ACCOUNT, "managed");
  markMagicSession();
  magic.isLoggedIn.mockResolvedValue(true);
  magic.request.mockImplementation(async ({ method }: { method: string }) => (method === "eth_accounts" ? [ACCOUNT] : "0x1234"));
  return { signed: () => magic.request.mock.calls.filter(([r]) => (r as { method: string }).method === "eth_signTypedData_v4").length };
}

/** The web Shop's in-app wallet, its everyday contract check passed (managed-typed-data.test.ts tests it). */
const webShop = (check: (typed: unknown) => Promise<void> = async () => undefined) => managedShopProvider(ACCOUNT, undefined, check, undefined, undefined, webShopResale);

const ask = (provider: ReturnType<typeof webShop>, confirmed: ConfirmedIntent<SigningIntent>, typed: unknown, live: () => boolean = () => true) =>
  intentProvider(provider, confirmed, live).request({ method: "eth_signTypedData_v4", params: [ACCOUNT, typed] });

/** A step's confirmed intent, bound to the operation `key` started. */
const bound = <I extends SigningIntent>(intent: I, key: object) => forResale(confirmIntent(intent), key);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  process.env.THIRDWEB_CLIENT_ID = "test-client-id";
  const storage = fakeLocalStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage, __DCL_PUBLIC__: { magicApiKey: "pk_test" } });
  vi.resetAllMocks();
  factory.isDecentralandCollection.mockResolvedValue(true);
  primeRemoteFlags({ [FLAG]: true });
});

afterEach(() => {
  primeRemoteFlags(null);
  setThirdwebSession(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.THIRDWEB_CLIENT_ID;
});

describe.each(WALLETS)("when an email account signed in with %s re-prices its listing on the web Shop", (wallet) => {
  it("should sign the permission, the old listing's cancellation and the new listing, each as reviewed", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const key = reviewResale(editReview(old), () => true)!;
    expect(key).not.toBeNull();
    const provider = webShop();
    const grant = grantOf();
    const cancel = cancelOf(old);
    const list = listOf();
    await expect(ask(provider, bound(grant.intent, key), grant.typed)).resolves.toBe("0x1234");
    await expect(ask(provider, bound(cancel.intent, key), cancel.typed)).resolves.toBe("0x1234");
    await expect(ask(provider, bound(list.intent, key), list.typed)).resolves.toBe("0x1234");
    expect(signer.signed()).toBe(3);
  });

  it("should cancel a listing signed on an older marketplace there, but list the new one only on the current one", async () => {
    const signer = signIn(wallet);
    const old = await listing(OLDER);
    const key = reviewResale(editReview(old), () => true)!;
    const cancel = cancelOf(old, OLDER);
    await expect(ask(webShop(), bound(cancel.intent, key), cancel.typed)).resolves.toBe("0x1234");
    const older = listOf({ venue: OLDER });
    await expect(ask(webShop(), bound(older.intent, key), older.typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(1);
  });

  it("should sign nothing through a wallet no host handed the web Shop's word, with the switch on", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const key = reviewResale(editReview(old), () => true)!;
    const bare = managedShopProvider(ACCOUNT, undefined, async () => undefined);
    for (const step of [grantOf(), cancelOf(old), listOf()]) {
      await expect(ask(bare, bound(step.intent, key), step.typed)).rejects.toMatchObject({ code: 4100 });
    }
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing for a step no reviewed operation was bound to", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    reviewResale(editReview(old), () => true);
    for (const step of [grantOf(), cancelOf(old), listOf()]) {
      await expect(ask(webShop(), confirmIntent(step.intent), step.typed)).rejects.toMatchObject({ code: 4100 });
    }
    expect(signer.signed()).toBe(0);
  });

  it("should sign no step the operation doesn't take: a removal's permission or new listing, a sale's cancellation", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const removal = reviewResale(editReview(old, { op: "removeListing", disclosed: true, next: null }), () => true)!;
    const sale = reviewResale(editReview(old, { op: "sell", current: null }), () => true)!;
    await expect(ask(webShop(), bound(grantOf().intent, removal), grantOf().typed)).rejects.toMatchObject({ code: 4100 });
    await expect(ask(webShop(), bound(listOf().intent, removal), listOf().typed)).rejects.toMatchObject({ code: 4100 });
    await expect(ask(webShop(), bound(cancelOf(old).intent, sale), cancelOf(old).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing for another token, or a collection no Decentraland factory deployed", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const key = reviewResale(editReview(old), () => true)!;
    const other = listOf({ tokenId: "43" });
    await expect(ask(webShop(), bound(other.intent, key), other.typed)).rejects.toMatchObject({ code: 4100 });
    factory.isDecentralandCollection.mockResolvedValue(false);
    const copy = reviewResale(editReview(old, { contract: "0x00000000000000000000000000000000000000c9" }), () => true)!;
    const list = listOf();
    const elsewhere = { ...list.intent, asset: { kind: "token", contract: "0x00000000000000000000000000000000000000c9", tokenId: 42n } } as const;
    await expect(ask(webShop(), bound(elsewhere, copy), { ...list.typed, message: { ...list.typed.message, sent: [{ ...list.typed.message.sent[0], contractAddress: "0x00000000000000000000000000000000000000c9" }] } })).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign no permission the screen didn't disclose, nor one to an older marketplace", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const silent = reviewResale(editReview(old, { disclosed: false }), () => true)!;
    await expect(ask(webShop(), bound(grantOf().intent, silent), grantOf().typed)).rejects.toMatchObject({ code: 4100 });
    const key = reviewResale(editReview(old), () => true)!;
    const older = grantOf(OLDER.address);
    await expect(ask(webShop(), bound(older.intent, key), older.typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it.each([
    ["another price", { price: NEW_PRICE + 1n }],
    ["two uses", { uses: 2 }],
    ["another beneficiary", { beneficiary: "0x00000000000000000000000000000000000000f1" }],
    ["another expiry", { expiresAtMs: LATER - DAY }],
  ])("should sign no new listing with %s than pressed", async (_, over) => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    const list = listOf(over);
    await expect(ask(webShop(), bound(list.intent, key), list.typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign no new listing whose own date is a second before the one pressed", async () => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    const list = listOf();
    const typed = { ...list.typed, message: { ...list.typed.message, checks: { ...list.typed.message.checks, expiration: String(BigInt(list.typed.message.checks.expiration as never) - 1n) } } };
    await expect(ask(webShop(), bound(list.intent, key), typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign no new listing whose date has passed", async () => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    vi.setSystemTime(LATER + 1);
    const list = listOf();
    await expect(ask(webShop(), bound(list.intent, key), list.typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should cancel no trade whose signature isn't its signer's on its venue, nor one with other terms than read", async () => {
    const signer = signIn(wallet);
    const forged = await listing(MARKET, stranger);
    const key = reviewResale(editReview(forged), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(forged).intent, key), cancelOf(forged).typed)).rejects.toMatchObject({ code: 4100 });
    const old = await listing();
    const cheaper = reviewResale(editReview(old, { current: { ...reviewedOf(old), priceWei: PRICE - 1n } }), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(old).intent, cheaper), cancelOf(old).typed)).rejects.toMatchObject({ code: 4100 });
    const inDollars = reviewResale(editReview(old, { current: { ...reviewedOf(old), usdPegged: true } }), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(old).intent, inDollars), cancelOf(old).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should cancel a listing priced in dollars only when it was reviewed in dollars", async () => {
    const signer = signIn(wallet);
    const old = await listing(MARKET, owner, "42", "5a", 2);
    const inMana = reviewResale(editReview(old), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(old).intent, inMana), cancelOf(old).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
    const inDollars = reviewResale(editReview(old, { current: { ...reviewedOf(old), usdPegged: true } }), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(old).intent, inDollars), cancelOf(old).typed)).resolves.toBe("0x1234");
    expect(signer.signed()).toBe(1);
  });

  it("should cancel no other listing on the same terms: another salt, or the same trade under another signature", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const other = await listing(MARKET, owner, "42", "5b");
    for (const op of [{}, { op: "removeListing", next: null }] as const) {
      const key = reviewResale(editReview(old, op), () => true)!;
      await expect(ask(webShop(), bound(cancelOf(other).intent, key), cancelOf(other).typed)).rejects.toMatchObject({ code: 4100 });
    }
    // Recovers to the same signer, in other bytes: `v` as 0 or 1.
    const v = Number.parseInt(old.signature.slice(-2), 16) - 27;
    const resigned = { ...old, signature: `${old.signature.slice(0, -2)}0${v}` };
    const key = reviewResale(editReview(old), () => true)!;
    await expect(ask(webShop(), bound(cancelOf(resigned).intent, key), cancelOf(resigned).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
    await expect(ask(webShop(), bound(cancelOf(old).intent, key), cancelOf(old).typed)).resolves.toBe("0x1234");
  });

  it("should sign no step once the new listing's second has come, and take a listing down whatever the time", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const removal = reviewResale(editReview(old, { op: "removeListing", next: null }), () => true)!;
    for (const step of [grantOf(), cancelOf(old), listOf()]) {
      vi.setSystemTime(NOW);
      const key = reviewResale(editReview(old), () => true)!;
      vi.setSystemTime(LATER);
      await expect(ask(webShop(), bound(step.intent, key), step.typed)).rejects.toMatchObject({ code: 4100, message: "The listing's date has passed. Nothing was signed." });
      // For good, even if the clock goes back.
      vi.setSystemTime(NOW);
      expect([resaleHolds(key), resaleEnded(key)]).toEqual([false, "date"]);
    }
    expect(signer.signed()).toBe(0);
    vi.setSystemTime(LATER + DAY);
    await expect(ask(webShop(), bound(cancelOf(old).intent, removal), cancelOf(old).typed)).resolves.toBe("0x1234");
  });

  it("should ask for no signature when the new listing's date passes while the contract check reads", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const key = reviewResale(editReview(old), () => true)!;
    await expect(ask(webShop(async () => void vi.setSystemTime(LATER)), bound(cancelOf(old).intent, key), cancelOf(old).typed)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(signer.signed()).toBe(0);
  });

  it("should start nothing while the switch is off or unread, or without the account's in-app sign-in here", async () => {
    signIn(wallet);
    const old = await listing();
    primeRemoteFlags({ [FLAG]: false });
    expect(reviewResale(editReview(old), () => true)).toBeNull();
    primeRemoteFlags({});
    expect(reviewResale(editReview(old), () => true)).toBeNull();
    primeRemoteFlags({ [FLAG]: true });
    expect(reviewResale(editReview(old, { account: stranger.address }), () => true)).toBeNull();
  });

  it("should sign nothing more once this page sees the switch off, even if it comes back on", async () => {
    const signer = signIn(wallet);
    const old = await listing();
    const key = reviewResale(editReview(old), () => true)!;
    await expect(ask(webShop(), bound(grantOf().intent, key), grantOf().typed)).resolves.toBe("0x1234");
    primeRemoteFlags({ [FLAG]: false });
    await expect(ask(webShop(), bound(cancelOf(old).intent, key), cancelOf(old).typed)).rejects.toMatchObject({ code: 4100 });
    primeRemoteFlags({ [FLAG]: true });
    await expect(ask(webShop(), bound(listOf().intent, key), listOf().typed)).rejects.toMatchObject({ code: 4100 });
    expect(resaleHolds(key)).toBe(false);
    expect(signer.signed()).toBe(1);
  });

  it("should keep signing on an upstream switch-off this page hasn't read: off is off as the page observed it", async () => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    // A primed page never reads the file again: the upstream answer doesn't reach it until a full load.
    const reader = vi.fn(async () => ({ flags: { [FLAG]: false }, variants: {} }));
    await refreshRemoteFlags(Date.now(), reader);
    expect(reader).not.toHaveBeenCalled();
    await expect(ask(webShop(), bound(grantOf().intent, key), grantOf().typed)).resolves.toBe("0x1234");
    expect(signer.signed()).toBe(1);
  });

  it("should sign nothing once the screen's review ended, even if the signer asks with a confirmation that always holds", async () => {
    const signer = signIn(wallet);
    let open = true;
    const key = reviewResale(editReview(await listing()), () => open)!;
    open = false;
    await expect(ask(webShop(), bound(grantOf().intent, key), grantOf().typed, () => true)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing when the switch goes off while the contract check reads", async () => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    const check = async () => void primeRemoteFlags({ [FLAG]: false });
    await expect(ask(webShop(check), bound(grantOf().intent, key), grantOf().typed)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing under a new sign-in of the same account after the press", async () => {
    const signer = signIn(wallet);
    const key = reviewResale(editReview(await listing()), () => true)!;
    if (wallet === "thirdweb") setThirdwebSession({ token: "example-session-2", address: ACCOUNT });
    else markMagicSession();
    await expect(ask(webShop(), bound(grantOf().intent, key), grantOf().typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });
});

describe.each(WALLETS)("when an email account signed in with %s takes an on-chain order down", (wallet) => {
  type Slot = { id?: string; seller?: string; price?: bigint; expiry?: bigint };
  let restore: () => void;
  /** What each book holds for token 42; `Error` when it can't be read. */
  let slots: Record<string, Slot | Error>;
  /** The account's turn in each book. */
  let turn: bigint;
  beforeEach(() => {
    turn = BigInt(cancelOrderOf(BOOKS[0]!).typed.message.nonce);
    slots = Object.fromEntries(BOOKS.map((book) => [book.address, {}]));
    restore = fakeChain({
      contracts: Object.fromEntries(BOOKS.map((book) => [book.address, {
        abi: [...LEGACY_MARKETPLACE_ABI, ...COLLECTION_V2_ABI],
        answer: (fn: string) => {
          if (fn === "getNonce") return turn;
          const slot = slots[book.address]!;
          if (slot instanceof Error) throw slot;
          return [slot.id ?? ORDER_ID, slot.seller ?? ACCOUNT, COLLECTION, slot.price ?? PRICE, slot.expiry ?? UNTIL];
        },
      }])),
    });
  });
  afterEach(() => restore());
  const removal = (book: ContractData, over: Partial<ResaleReview> = {}): ResaleReview => ({ op: "removeListing", account: ACCOUNT, chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n, disclosed: false, current: reviewedOrder(book), next: null, ...over });

  it.each(BOOKS)("should sign it on its book ($version), for a removal and for a new price", async (book) => {
    const signer = signIn(wallet);
    const { intent, typed } = cancelOrderOf(book);
    for (const review of [removal(book), removal(book, { op: "editPrice", next: { priceWei: NEW_PRICE, expiresAtMs: LATER } })]) {
      await expect(ask(webShop(), bound(intent, reviewResale(review, () => true)!), typed)).resolves.toBe("0x1234");
    }
    expect(signer.signed()).toBe(2);
  });

  it.each<[string, Slot | Error]>([
    ["another order", { id: `0x${"c2".repeat(32)}` }],
    ["it at another price", { price: PRICE - 1n }],
    ["it until another date", { expiry: UNTIL + 1n }],
    ["it from another seller", { seller: stranger.address }],
    ["something it can't read", new Error("offline")],
  ])("should sign nothing when the book holds %s right before it", async (_, slot) => {
    const signer = signIn(wallet);
    const [book] = BOOKS;
    const { intent, typed } = cancelOrderOf(book!);
    slots[book!.address] = slot;
    await expect(ask(webShop(), bound(intent, reviewResale(removal(book!), () => true)!), typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing for a turn that isn't the account's next one on the book", async () => {
    const signer = signIn(wallet);
    const [book] = BOOKS;
    const { intent, typed } = cancelOrderOf(book!);
    const signedFor = turn;
    for (const now of [signedFor + 1n, signedFor + 2n]) {
      turn = now;
      await expect(ask(webShop(), bound(intent, reviewResale(removal(book!), () => true)!), typed)).rejects.toMatchObject({ code: 4100 });
    }
    turn = signedFor;
    const later = { ...typed, message: { ...typed.message, nonce: String(signedFor + 1n) } };
    await expect(ask(webShop(), bound(intent, reviewResale(removal(book!), () => true)!), later)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign nothing past its date, on another book, for another token, or for what wasn't reviewed as an order", async () => {
    const signer = signIn(wallet);
    const [book, first] = BOOKS as [ContractData, ContractData];
    const refused = async (step: ReturnType<typeof cancelOrderOf>, review: ResaleReview) =>
      expect(ask(webShop(), bound(step.intent, reviewResale(review, () => true)!), step.typed)).rejects.toMatchObject({ code: 4100 });
    await refused(cancelOrderOf(first), removal(book));
    await refused(cancelOrderOf(book, 43n), removal(book));
    await refused(cancelOrderOf(book), removal(book, { current: { ...reviewedOrder(book), order: undefined } }));
    await refused(cancelOrderOf(book), removal(book, { op: "sell", current: null, next: { priceWei: NEW_PRICE, expiresAtMs: LATER } }));
    // A signed listing under review is never an order's.
    const old = await listing();
    await refused(cancelOrderOf(book), editReview(old));
    await expect(ask(webShop(), confirmIntent(cancelOrderOf(book).intent), cancelOrderOf(book).typed)).rejects.toMatchObject({ code: 4100 });
    vi.setSystemTime(LATER);
    await refused(cancelOrderOf(book), removal(book));
    expect(signer.signed()).toBe(0);
  });
});

describe("when the switch goes off while Magic proves its login", () => {
  it("should not ask Magic to sign", async () => {
    signIn("magic");
    const key = reviewResale(editReview(await listing()), () => true)!;
    magic.request.mockImplementation(async ({ method }: { method: string }) => {
      if (method !== "eth_accounts") return "0x1234";
      primeRemoteFlags({ [FLAG]: false });
      return [ACCOUNT];
    });
    await expect(ask(webShop(), bound(grantOf().intent, key), grantOf().typed)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(magic.request.mock.calls.map(([r]) => (r as { method: string }).method)).toEqual(["eth_accounts"]);
  });
});

describe("when an email account's existing paths sign with the switch off", () => {
  it("should cancel a bid and a primary listing as before", async () => {
    primeRemoteFlags({ [FLAG]: false });
    const signer = signIn("thirdweb");
    const bid = onChainTrade(
      { ...(await listing()), sent: [{ assetType: 1, contractAddress: MANA, amount: PRICE.toString(), extra: "" }], received: [{ assetType: 3, contractAddress: COLLECTION, tokenId: "42", extra: "", beneficiary: ACCOUNT }] },
      ACCOUNT,
    );
    const primary = onChainTrade(
      { ...(await listing()), sent: [{ assetType: 4, contractAddress: COLLECTION, itemId: "7", extra: "" }], received: [{ assetType: 1, contractAddress: MANA, amount: PRICE.toString(), extra: "", beneficiary: ACCOUNT }] },
      ACCOUNT,
    );
    for (const trade of [bid, primary]) {
      const typed = metaTx(venueDomain(MARKET), "functionData", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[trade]] }));
      await expect(ask(webShop(), confirmIntent({ kind: "tradeCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: MARKET.address, trade }), typed)).resolves.toBe("0x1234");
    }
    expect(signer.signed()).toBe(2);
  });
});

describe.each(WALLETS)("when an email account signed in with %s accepts an offer on the web Shop", (wallet) => {
  const BIDDER = stranger.address.toLowerCase();
  /** The stranger's offer on the token, signed on `venue` by `signer`. */
  async function offer(o: { venue?: ContractData; signer?: typeof owner; amount?: bigint; salt?: string } = {}): Promise<Trade> {
    const { venue = MARKET, signer = stranger, amount = PRICE, salt = "5a" } = o;
    const unsigned = {
      signer: BIDDER,
      network: "MATIC" as const,
      chainId: CHAIN_ID,
      type: "bid" as const,
      checks: { uses: 1, expiration: LATER, effective: NOW - DAY, salt: `0x${salt.repeat(32)}`, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 1 as const, contractAddress: MANA, amount: amount.toString(), extra: "" }],
      received: [{ assetType: 3 as const, contractAddress: COLLECTION, tokenId: "42", extra: "", beneficiary: BIDDER }],
    };
    const signature = await signer.signTypedData(tradeTypedData(unsigned as never, venue) as Parameters<typeof owner.signTypedData>[0]);
    return { ...unsigned, signature, id: "bid-1", contract: venue.address } as unknown as Trade;
  }
  const acceptOf = (taken: Trade, venue: ContractData = MARKET) => {
    const trade = onChainTrade(taken, ACCOUNT);
    return {
      intent: { kind: "offerAccept", account: ACCOUNT, chainId: CHAIN_ID, venue: venue.address, trade } as const,
      typed: metaTx(venueDomain(venue), "functionData", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[trade]] })),
    };
  };
  const review = (taken: Trade, over: Partial<ResaleReview> = {}): ResaleReview => ({
    op: "acceptOffer",
    account: ACCOUNT,
    chainId: CHAIN_ID,
    contract: COLLECTION,
    tokenId: 42n,
    disclosed: true,
    current: null,
    next: null,
    offer: {
      venue: taken.contract,
      bidder: taken.signer,
      priceWei: PRICE,
      expiration: onChainTrade(taken, ACCOUNT).checks.expiration,
      acceptance: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(taken, ACCOUNT)]] }),
    },
    ...over,
  });

  it("should sign the permission and that offer's acceptance, each once", async () => {
    const signer = signIn(wallet);
    const taken = await offer();
    const key = reviewResale(review(taken), () => true)!;
    const provider = webShop();
    await expect(ask(provider, bound(grantOf().intent, key), grantOf().typed)).resolves.toBe("0x1234");
    const accept = bound(acceptOf(taken).intent, key);
    await expect(ask(provider, accept, acceptOf(taken).typed)).resolves.toBe("0x1234");
    await expect(ask(provider, accept, acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(2);
  });

  it.each<[string, () => Promise<Trade>]>([
    ["another salt", () => offer({ salt: "5b" })],
    ["a lower price", () => offer({ amount: PRICE - 1n })],
    ["the bidder's name on someone else's signature", () => offer({ signer: owner })],
  ])("should sign no other offer than the one reviewed: %s", async (_, other) => {
    const signer = signIn(wallet);
    const key = reviewResale(review(await offer()), () => true)!;
    const step = acceptOf(await other());
    await expect(ask(webShop(), bound(step.intent, key), step.typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign none whose signature isn't its bidder's, even as reviewed", async () => {
    const signer = signIn(wallet);
    const forged = await offer({ signer: owner });
    const key = reviewResale(review(forged), () => true)!;
    await expect(ask(webShop(), bound(acceptOf(forged).intent, key), acceptOf(forged).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should sign none on an older marketplace, nor on another token", async () => {
    const signer = signIn(wallet);
    const older = await offer({ venue: OLDER });
    const key = reviewResale(review(older), () => true)!;
    await expect(ask(webShop(), bound(acceptOf(older, OLDER).intent, key), acceptOf(older, OLDER).typed)).rejects.toMatchObject({ code: 4100 });
    const taken = await offer();
    const elsewhere = reviewResale(review(taken, { tokenId: 43n }), () => true)!;
    await expect(ask(webShop(), bound(acceptOf(taken).intent, elsewhere), acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it("should take no other step, and be taken by no other operation or host", async () => {
    const signer = signIn(wallet);
    const taken = await offer();
    const old = await listing();
    const key = reviewResale(review(taken), () => true)!;
    for (const step of [cancelOf(old), listOf()]) await expect(ask(webShop(), bound(step.intent, key), step.typed)).rejects.toMatchObject({ code: 4100 });
    const edit = reviewResale(editReview(old), () => true)!;
    await expect(ask(webShop(), bound(acceptOf(taken).intent, edit), acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    await expect(ask(managedShopProvider(ACCOUNT, undefined, async () => undefined), bound(acceptOf(taken).intent, key), acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    await expect(ask(webShop(), confirmIntent(acceptOf(taken).intent), acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    expect(signer.signed()).toBe(0);
  });

  it.each<[string, () => void, string]>([
    ["the switch goes off", () => primeRemoteFlags({ [FLAG]: false }), "off"],
    ["the offer's second comes", () => void vi.setSystemTime(LATER), "date"],
    ["the same account signs in again", () => void signIn(wallet, "example-session-2"), "review"],
  ])("should end for good once %s", async (_, change, why) => {
    const signer = signIn(wallet);
    const taken = await offer();
    const key = reviewResale(review(taken), () => true)!;
    change();
    await expect(ask(webShop(), bound(acceptOf(taken).intent, key), acceptOf(taken).typed)).rejects.toMatchObject({ code: 4100 });
    expect([resaleHolds(key), resaleEnded(key), signer.signed()]).toEqual([false, why, 0]);
  });

  it("should start none without its offer, or with a listing's terms too", async () => {
    signIn(wallet);
    const taken = await offer();
    expect(reviewResale(review(taken, { offer: null }), () => true)).toBeNull();
    expect(reviewResale(review(taken, { next: { priceWei: PRICE, expiresAtMs: LATER } }), () => true)).toBeNull();
    expect(reviewResale(review(taken, { op: "sell", next: { priceWei: PRICE, expiresAtMs: LATER } }), () => true)).toBeNull();
  });
});
