// An email account's actions on Ethereum (`actions.ts`), on a fork of mainnet (ETH_FORK_RPC_URL, an anvil started with
// --fork-url on mainnet): the real store, sender and signer with a key made for the run, against the deployed LAND and
// marketplaces. A listing is taken down, and buying it fails. It logs the gas each one takes, which its ceiling is set from.
// Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, toFunctionSelector, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setShopRpc } from "../lib/rpc";
import { createManaListing, onChainTrade, type Trade } from "../lib/trades";
import { listingRemoval, orderRemoval } from "./actions";
import { createOfferSigner } from "./offerSigner";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";
import type { EthereumPurchase } from "./venue";

const FORK = process.env.ETH_FORK_RPC_URL;
const MANA_HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const M = 10n ** 18n;
const { land } = landNetwork(1);
const LAND = parseAbi(["function encodeTokenId(int256,int256) view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function setApprovalForAll(address,bool)", "function transferFrom(address,address,uint256)"]);
const ITEM = { name: "a parcel", kind: "LAND" };
const REVIEW = { live: () => true, seen: undefined };

describe.skipIf(!FORK)("an email account's actions on the deployed contracts, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK) });
  const market = latestOffChainMarketplace(1).address as Hex;
  const mana = manaToken(1).address as Hex;
  const buyer = privateKeyToAccount(generatePrivateKey());
  const seller = privateKeyToAccount(generatePrivateKey());
  const account = seller.address.toLowerCase();
  const records = memoryRecords();
  const lock = queueLock();
  let parcels: bigint[] = [];
  let expiresAtMs = 0;

  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const now = () => Date.now();
  const wallet = managedShopProvider(
    account,
    async () => Promise.reject(new Error("never the everyday signer")),
    async () => Promise.reject(new Error("never the everyday check")),
    createEthereumSender({ buildChainId: () => 1, now, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))), lock, records, signer: async () => ({ address: account, signTransaction: (tx) => seller.signTransaction({ type: "eip1559", ...tx }) }), held: () => true }),
    createOfferSigner({ buildChainId: () => 1, held: () => true, sign: async (typed) => seller.signTypedData(typed as never) }),
  );
  /** Signs the account's listings as a browser wallet would. */
  const signs = { request: async ({ method, params }: { method: string; params?: unknown }) => (method === "eth_accounts" || method === "eth_requestAccounts" ? [seller.address] : seller.signTypedData(typeof (params as unknown[])[1] === "string" ? JSON.parse((params as string[])[1]!) : (params as never[])[1])) } as never;
  const store = (purchase: EthereumPurchase) =>
    new EthereumPurchaseStore(purchase, { chainId: 1, account, provider: () => wallet, records, lock, turn: pageTurn(), signedIn: () => true, now, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))) });

  /** Sends from an account of the fork, and answers whether it went through, with its gas. */
  async function send(from: Hex, to: Hex, data: Hex): Promise<{ ok: boolean; gas: bigint }> {
    await test.impersonateAccount({ address: from });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x1e8480" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    const receipt = await chain.waitForTransactionReceipt({ hash });
    return { ok: receipt.status === "success", gas: receipt.gasUsed };
  }
  /** Whether `by` could accept it now; the contract's refusal when it couldn't. */
  const couldAccept = (trade: Trade, by: Hex) =>
    chain.estimateGas({ account: by, to: market, data: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, by)]] } as never) }).then(
      () => "yes",
      (e: Error) => /0x[0-9a-f]{8}\b/.exec(e.message.split("data:").pop() ?? "")?.[0] ?? e.message.split("\n")[0]!,
    );
  const ownerOf = async (id: bigint) => ((await chain.readContract({ address: land, abi: LAND, functionName: "ownerOf", args: [id] })) as string).toLowerCase();

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    for (const address of [buyer.address, seller.address, MANA_HOLDER]) await test.setBalance({ address, value: 10n ** 20n });
    expect((await send(MANA_HOLDER, mana, encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), functionName: "transfer", args: [buyer.address, 200n * M] }))).ok).toBe(true);
    // A parcel of mainnet, handed to the seller on the fork.
    for (let x = 60n; parcels.length < 1; x++) {
      const id = (await chain.readContract({ address: land, abi: LAND, functionName: "encodeTokenId", args: [x, 60n] })) as bigint;
      const owner = (await ownerOf(id)) as Hex;
      await test.setBalance({ address: owner, value: 10n ** 19n });
      if ((await send(owner, land, encodeFunctionData({ abi: LAND, functionName: "transferFrom", args: [owner, seller.address, id] }))).ok) parcels = [...parcels, id];
    }
    expect((await send(seller.address, land, encodeFunctionData({ abi: LAND, functionName: "setApprovalForAll", args: [market, true] }))).ok).toBe(true);
    expect((await send(buyer.address, mana, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [market, 10n * M] }))).ok).toBe(true);
    // A trade is good from the moment it is signed by this machine's clock, which the fork's blocks are behind.
    const soon = Math.floor(now() / 1000) + 600;
    await test.setNextBlockTimestamp({ timestamp: BigInt(soon) });
    await test.mine({ blocks: 1 });
    expiresAtMs = (soon + 7 * 86_400) * 1000;
  }, 600_000);

  it("should take a listing down, so that buying it fails", { timeout: 300_000 }, async () => {
    // The account lists a parcel of its own.
    const nft = { contractAddress: land, chainId: 1 as const, tokenId: parcels[0]!.toString() };
    const made = await createManaListing({
      provider: signs,
      review: REVIEW,
      nft,
      priceWei: 10n * M,
      expiresAtMs,
    });
    const listing: Trade = { ...made, id: "listing", contract: market };
    expect(await couldAccept(listing, buyer.address)).toBe("yes");
    const purchase: EthereumPurchase = { kind: "action", chainId: 1, action: listingRemoval(listing, nft, account)!, item: ITEM };
    const s = store(purchase);
    await s.refresh();
    expect(s.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["unlist"] });
    expect(await s.confirm()).toBe(true);
    const { gasUsed } = await chain.getTransactionReceipt({ hash: records.read(account).at(-1)!.hash });
    console.info(`remove a listing: ${gasUsed} gas`);
    expect(await couldAccept(listing, buyer.address)).toBe(toFunctionSelector("UsingCancelledSignature()"));
    expect(await ownerOf(parcels[0]!)).toBe(account);
    // Nothing is left to take down.
    expect(await store(purchase).refresh()).toBe(true);
  });

  describe("and it is an older listing, an order of the older marketplace", () => {
    const book = LEGACY_MARKETPLACE[1]!.address as Hex;
    const ORDERS = parseAbi(["function createOrder(address,uint256,uint256,uint256)", "function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
    const orderNow = async () => ((await chain.readContract({ address: book, abi: ORDERS, functionName: "orderByAssetId", args: [land, parcels[0]!] })) as readonly [Hex, ...unknown[]])[0];
    const list = async (price: bigint) => {
      expect((await send(seller.address, book, encodeFunctionData({ abi: ORDERS, functionName: "createOrder", args: [land, parcels[0]!, price, BigInt(expiresAtMs / 1000)] }))).ok).toBe(true);
      return orderNow();
    };
    const buy = () => send(buyer.address, book, encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "executeOrder", args: [land, parcels[0]!, 10n * M] }));
    const removal = (order: Hex): EthereumPurchase => ({ kind: "action", chainId: 1, action: orderRemoval({ marketplace: book, order }, { contractAddress: land, tokenId: parcels[0]!.toString() }, account), item: ITEM });

    beforeAll(async () => {
      if (!FORK) return;
      expect((await send(seller.address, land, encodeFunctionData({ abi: LAND, functionName: "setApprovalForAll", args: [book, true] }))).ok).toBe(true);
      expect((await send(buyer.address, mana, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [book, 10n * M] }))).ok).toBe(true);
    }, 300_000);

    it("should take it down, so that buying it fails", { timeout: 300_000 }, async () => {
      const order = await list(10n * M);
      const s = store(removal(order));
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["unlist"] });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot().done).toMatchObject({ kind: "unlisted" });
      expect(s.snapshot().done?.another).toBeUndefined();
      const sent = records.read(account).at(-1)!;
      expect(sent.removed).toBe(order);
      console.info(`remove an older listing: ${(await chain.getTransactionReceipt({ hash: sent.hash })).gasUsed} gas`);
      expect(BigInt(await orderNow())).toBe(0n);
      expect((await buy()).ok).toBe(false);
      expect(await ownerOf(parcels[0]!)).toBe(account);
      expect(await store(removal(order)).refresh()).toBe(true);
    });

    it("should have nothing to send for one that a newer one replaced, and take the newer one down", { timeout: 300_000 }, async () => {
      const [first, second] = [await list(10n * M), await list(9n * M)];
      expect(second).not.toBe(first);
      const old = store(removal(first));
      expect(await old.refresh()).toBe(true);
      expect(old.snapshot()).toMatchObject({ done: { kind: "unlisted", steps: [] } });
      const s = store(removal(second));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(records.read(account).at(-1)!.removed).toBe(second);
    });

    it("should leave somebody else's where it is", { timeout: 300_000 }, async () => {
      const order = await list(10n * M);
      expect((await send(buyer.address, book, encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [land, parcels[0]!] }))).ok).toBe(false);
      expect(await orderNow()).toBe(order);
    });
  });

  describe("and it is a NAME's", () => {
    const names = landNetwork(1).nameRegistrar as Hex;
    const book = LEGACY_MARKETPLACE[1]!.address as Hex;
    const NAMES = parseAbi(["function tokenByIndex(uint256) view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function transferFrom(address,address,uint256)", "function setApprovalForAll(address,bool)"]);
    const ORDERS = parseAbi(["function createOrder(address,uint256,uint256,uint256)", "function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);
    const holder = async () => ((await chain.readContract({ address: names, abi: NAMES, functionName: "ownerOf", args: [name] })) as string).toLowerCase();
    let name: bigint;

    beforeAll(async () => {
      if (!FORK) return;
      // A NAME of mainnet, handed to the seller on the fork.
      for (let i = 1000n, given = false; !given; i++) {
        name = (await chain.readContract({ address: names, abi: NAMES, functionName: "tokenByIndex", args: [i] })) as bigint;
        const owner = (await holder()) as Hex;
        await test.setBalance({ address: owner, value: 10n ** 19n });
        given = (await send(owner, names, encodeFunctionData({ abi: NAMES, functionName: "transferFrom", args: [owner, seller.address, name] }))).ok;
      }
      for (const by of [market, book]) expect((await send(seller.address, names, encodeFunctionData({ abi: NAMES, functionName: "setApprovalForAll", args: [by, true] }))).ok).toBe(true);
    }, 300_000);

    it("should take down one the account signed, so that buying it fails", { timeout: 300_000 }, async () => {
      const nft = { contractAddress: names, chainId: 1 as const, tokenId: name.toString() };
      const made = await createManaListing({ provider: signs, review: REVIEW, nft, priceWei: 10n * M, expiresAtMs });
      const listing: Trade = { ...made, id: "name-listing", contract: market };
      expect(await couldAccept(listing, buyer.address)).toBe("yes");
      const s = store({ kind: "action", chainId: 1, action: listingRemoval(listing, nft, account)!, item: ITEM });
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot().done).toMatchObject({ kind: "unlisted" });
      expect(await couldAccept(listing, buyer.address)).toBe(toFunctionSelector("UsingCancelledSignature()"));
      expect(await holder()).toBe(account);
    });

    it("should take down an older one", { timeout: 300_000 }, async () => {
      const orderNow = async () => ((await chain.readContract({ address: book, abi: ORDERS, functionName: "orderByAssetId", args: [names, name] })) as readonly [Hex, ...unknown[]])[0];
      expect((await send(seller.address, book, encodeFunctionData({ abi: ORDERS, functionName: "createOrder", args: [names, name, 10n * M, BigInt(expiresAtMs / 1000)] }))).ok).toBe(true);
      const order = await orderNow();
      const s = store({ kind: "action", chainId: 1, action: orderRemoval({ marketplace: book, order }, { contractAddress: names, tokenId: name.toString() }, account), item: ITEM });
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(records.read(account).at(-1)!.removed).toBe(order);
      expect(BigInt(await orderNow())).toBe(0n);
      expect(await holder()).toBe(account);
    });
  });
});
