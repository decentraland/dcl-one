// The whole way of an email account's offers on Ethereum, on a fork of mainnet (ETH_FORK_RPC_URL, an anvil started with
// --fork-url on mainnet): the real store, sender and signer with a key made for the run, against the deployed MANA,
// registrar and newest marketplace. Two offers take one approval for both, over an allowance that was set; their owners
// accept them one after the other; a third is cancelled, and accepting it fails; and a purchase by a trade spends what a
// fourth counted on, until it is approved again. It logs the gas of each step. Skipped unless ETH_FORK_RPC_URL is set: it
// needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, toFunctionSelector, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setShopRpc } from "../lib/rpc";
import { createBidTrade, createManaListing, onChainTrade, type Trade } from "../lib/trades";
import { createOfferSigner } from "./offerSigner";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";
import type { EthereumPurchase } from "./venue";

const FORK = process.env.ETH_FORK_RPC_URL;
const MANA_HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const M = 10n ** 18n;
const { nameRegistrar } = landNetwork(1);
const NAMES = parseAbi(["function tokenByIndex(uint256) view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function setApprovalForAll(address,bool)", "function transferFrom(address,address,uint256)"]);
const ITEM = { name: "a NAME", kind: "NAME" };
const REVIEW = { live: () => true };

describe.skipIf(!FORK)("an email account's offers on the deployed marketplace, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK) });
  const market = latestOffChainMarketplace(1).address as Hex;
  const mana = manaToken(1).address as Hex;
  const buyer = privateKeyToAccount(generatePrivateKey());
  const seller = privateKeyToAccount(generatePrivateKey());
  const account = buyer.address.toLowerCase();
  const records = memoryRecords();
  const lock = queueLock();
  let names: bigint[] = [];
  let expiresAtMs = 0;

  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const now = () => Date.now();
  const wallet = managedShopProvider(
    account,
    async () => Promise.reject(new Error("never the everyday signer")),
    async () => Promise.reject(new Error("never the everyday check")),
    createEthereumSender({ buildChainId: () => 1, now, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200))), lock, records, signer: async () => ({ address: account, signTransaction: (tx) => buyer.signTransaction({ type: "eip1559", ...tx }) }), capable: () => true }),
    createOfferSigner({ buildChainId: () => 1, capable: () => true, sign: async (typed) => buyer.signTypedData(typed as never) }),
  );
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
  const accept = (trade: Trade, by: Hex) => send(by, market, encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, by)]] } as never));
  /** Whether `by` could accept it now; the contract's refusal when it couldn't. */
  const couldAccept = (trade: Trade, by: Hex) =>
    chain.estimateGas({ account: by, to: market, data: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, by)]] } as never) }).then(
      () => "yes",
      (e: Error) => /0x[0-9a-f]{8}\b/.exec(e.message.split("data:").pop() ?? "")?.[0] ?? e.message.split("\n")[0]!,
    );
  const allowance = () => chain.readContract({ address: mana, abi: ERC20_ABI, functionName: "allowance", args: [account as Hex, market] }) as Promise<bigint>;
  const ownerOf = async (id: bigint) => ((await chain.readContract({ address: nameRegistrar, abi: NAMES, functionName: "ownerOf", args: [id] })) as string).toLowerCase();

  /** The offer as the dialog signs it. */
  async function offerFor(id: bigint, priceWei: bigint): Promise<Trade> {
    const intent = confirmIntent({ kind: "bid" as const, account, chainId: 1 as const, asset: { kind: "token" as const, contract: nameRegistrar, tokenId: id }, priceWei, expiresAtMs });
    const made = await createBidTrade({ provider: intentProvider(wallet, intent, () => true), review: REVIEW, asset: { contractAddress: nameRegistrar, chainId: 1, tokenId: id.toString() }, priceWei, expiresAtMs });
    return { ...made, id: `offer-${id}`, contract: market };
  }
  /** Covers the offers as the dialog does: only when the allowance doesn't. */
  async function cover(price: bigint, open: bigint) {
    const s = store({ kind: "offer", chainId: 1, open, price, item: ITEM });
    const already = await s.refresh();
    if (!already) expect(await s.confirm(), JSON.stringify(s.snapshot(), (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(true);
    console.info(`approval for ${(open + price) / M} MANA: ${already ? "none needed" : JSON.stringify(s.snapshot().done, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    return already;
  }

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    for (const address of [buyer.address, seller.address, MANA_HOLDER]) await test.setBalance({ address, value: 10n ** 20n });
    expect((await send(MANA_HOLDER, mana, encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), functionName: "transfer", args: [buyer.address, 200n * M] }))).ok).toBe(true);
    // Five NAMEs of mainnet, handed to the seller on the fork.
    for (let i = 0n; names.length < 5; i++) {
      const id = (await chain.readContract({ address: nameRegistrar, abi: NAMES, functionName: "tokenByIndex", args: [1_000n + i] })) as bigint;
      const owner = (await ownerOf(id)) as Hex;
      await test.setBalance({ address: owner, value: 10n ** 19n });
      if ((await send(owner, nameRegistrar, encodeFunctionData({ abi: NAMES, functionName: "transferFrom", args: [owner, seller.address, id] }))).ok) names = [...names, id];
    }
    expect((await send(seller.address, nameRegistrar, encodeFunctionData({ abi: NAMES, functionName: "setApprovalForAll", args: [market, true] }))).ok).toBe(true);
    // An allowance left from before, short of both offers.
    expect((await send(account as Hex, mana, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [market, 1n * M] }))).ok).toBe(true);
    // A trade is good from the moment it is signed by this machine's clock, which the fork's blocks are behind.
    const soon = Math.floor(now() / 1000) + 600;
    await test.setNextBlockTimestamp({ timestamp: BigInt(soon) });
    await test.mine({ blocks: 1 });
    expiresAtMs = (soon + 7 * 86_400) * 1000;
  }, 600_000);

  it("should cover two offers at once, and have both accepted", { timeout: 300_000 }, async () => {
    const first = await offerFor(names[0]!, 10n * M);
    expect(await cover(20n * M, 10n * M)).toBe(false);
    expect(await allowance()).toBe(30n * M);
    const second = await offerFor(names[1]!, 20n * M);
    const one = await accept(first, seller.address);
    expect(one.ok).toBe(true);
    expect(await allowance()).toBe(20n * M);
    const two = await accept(second, seller.address);
    expect(two.ok).toBe(true);
    expect(await allowance()).toBe(0n);
    expect([await ownerOf(names[0]!), await ownerOf(names[1]!)]).toEqual([account, account]);
  });

  it("should cancel an offer, so that accepting it fails", { timeout: 300_000 }, async () => {
    await cover(15n * M, 0n);
    const offer = await offerFor(names[2]!, 15n * M);
    expect(await couldAccept(offer, seller.address)).toBe("yes");
    const s = store({ kind: "cancel", trade: offer, item: ITEM });
    await s.refresh();
    expect(s.snapshot().review).toMatchObject({ price: 15n * M, steps: ["cancel"] });
    expect(await s.confirm()).toBe(true);
    const cancelled = records.read(account).find((r) => r.purchase.includes(":cancel:"))!;
    const { gasUsed } = await chain.getTransactionReceipt({ hash: cancelled.hash });
    console.info(`cancel: ${gasUsed} gas`);
    expect(await couldAccept(offer, seller.address)).toBe(toFunctionSelector("UsingCancelledSignature()"));
    expect((await accept(offer, seller.address)).ok).toBe(false);
    expect(await ownerOf(names[2]!)).toBe(seller.address.toLowerCase());
    // Nothing is left to cancel.
    expect(await store({ kind: "cancel", trade: offer, item: ITEM }).refresh()).toBe(true);
  });

  it("should say what a purchase by a trade leaves, and cover the offer again", { timeout: 300_000 }, async () => {
    const offer = await offerFor(names[3]!, 15n * M);
    expect(await cover(0n, 15n * M)).toBe(true);
    // The seller's listing at the same price, signed as a browser wallet would.
    const listing = await createManaListing({
      provider: { request: async ({ method, params }: { method: string; params?: unknown }) => (method === "eth_accounts" || method === "eth_requestAccounts" ? [seller.address] : seller.signTypedData(typeof (params as unknown[])[1] === "string" ? JSON.parse((params as string[])[1]!) : (params as never[])[1])) } as never,
      review: REVIEW,
      nft: { contractAddress: nameRegistrar, chainId: 1, tokenId: names[4]!.toString() },
      priceWei: 10n * M,
      expiresAtMs,
    });
    const s = store({ kind: "trade", trade: { ...listing, id: "listing", contract: market }, item: ITEM });
    await s.refresh();
    expect(s.snapshot().review).toMatchObject({ approve: null, allowanceLeft: 5n * M });
    await s.confirm();
    expect(s.snapshot().send).toMatchObject({ kind: "complete" });
    expect(await allowance()).toBe(5n * M);
    expect(await couldAccept(offer, seller.address)).not.toBe("yes");
    expect(await cover(0n, 15n * M)).toBe(false);
    expect((await accept(offer, seller.address)).ok).toBe(true);
    expect(await ownerOf(names[3]!)).toBe(account);
  });
});
