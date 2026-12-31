// What an email account sends to sell a token to an offer on Ethereum (`actions.ts`), on a fork of mainnet (ETH_FORK_RPC_URL,
// an anvil started with --fork-url on mainnet): the real store, sender and signer with keys made for the run, against the
// deployed marketplaces and collections. The permission goes through on every collection it is offered for, and a parcel, an
// Estate and a wearable are sold for the MANA the offer said on the newest marketplace. The older ones are paused there, and
// an offer signed for one is refused before anything is sent. It logs the gas each call takes, which its ceiling is set from.
// Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { landNetwork } from "@shop/land/contracts";
import { deployedOffChainMarketplaces, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { actionGasLimit, type EthereumAction } from "@shop/market/lib/ethereumActions";
import { soldCollections } from "@shop/market/lib/sendable";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { setShopRpc } from "../lib/rpc";
import { onChainTrade, readSignatureIndexes, tradeTypedData, type Trade } from "../lib/trades";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";

const FORK = process.env.ETH_FORK_RPC_URL;
const net = landNetwork(1);
const MANA = manaToken(1).address as Hex;
const HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const PRICE = 100n * 10n ** 18n;
const ABI = parseAbi([
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function setApprovalForAll(address,bool)",
  "function isApprovedForAll(address,address) view returns (bool)",
  "function transferFrom(address,address,uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function encodeTokenId(int256,int256) view returns (uint256)",
  "function getFingerprintV2(uint256) view returns (bytes32)",
]);

describe.skipIf(!FORK)("an email account that sells to an offer, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK, { timeout: 300_000 }) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK, { timeout: 300_000 }) });
  const buyer = privateKeyToAccount(generatePrivateKey());
  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const read = <T,>(contract: string, functionName: string, args: readonly unknown[]) => chain.readContract({ address: contract as Hex, abi: ABI, functionName, args } as never) as Promise<T>;
  async function send(from: Hex, to: Hex, data: Hex) {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 21n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x4c4b40" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return chain.waitForTransactionReceipt({ hash });
  }

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    expect((await send(HOLDER, MANA, encodeFunctionData({ abi: ABI, functionName: "transfer", args: [buyer.address, 100n * PRICE] }))).status).toBe("success");
    for (const { address } of deployedOffChainMarketplaces(1)) expect((await send(buyer.address, MANA, encodeFunctionData({ abi: ABI, functionName: "approve", args: [address as Hex, 100n * PRICE] }))).status).toBe("success");
  }, 300_000);

  it("should be let in on every collection", { timeout: 600_000 }, async () => {
    const owner = privateKeyToAccount(generatePrivateKey()).address;
    const operator = deployedOffChainMarketplaces(1)[0]!.address as Hex;
    let most = 0n;
    for (const collection of soldCollections(1)) {
      const { status, gasUsed } = await send(owner, collection as Hex, encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [operator, true] }));
      expect([collection, status, await read(collection, "isApprovedForAll", [owner, operator])]).toEqual([collection, "success", true]);
      if (gasUsed > most) most = gasUsed;
    }
    console.info(`allow: at most ${most} gas over ${soldCollections(1).length} collections`);
    expect(most * 2n).toBeLessThan(actionGasLimit({ name: "allowSales" } as never, "osaka"));
  });

  // What the permission's screen says of the listings the account still has.
  it("should let a listing signed before it be bought, once given", { timeout: 600_000 }, async () => {
    const market = deployedOffChainMarketplaces(1)[0]!;
    const seller = privateKeyToAccount(generatePrivateKey());
    const tokenId = await read<bigint>(net.land, "encodeTokenId", [62n, 62n]);
    const owner = await read<Hex>(net.land, "ownerOf", [tokenId]);
    expect((await send(owner, net.land as Hex, encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [owner, seller.address, tokenId] }))).status).toBe("success");
    const { contractSignatureIndex, signerSignatureIndex } = await readSignatureIndexes(market, seller.address);
    const unsigned = {
      id: "listing",
      type: "public_nft_order",
      network: "ETHEREUM",
      chainId: 1,
      contract: market.address,
      signer: seller.address,
      signature: "0x",
      checks: { uses: 1, expiration: Date.now() + 86_400_000 * 30, effective: Date.now() - 86_400_000, salt: `0x${"5b".repeat(32)}`, contractSignatureIndex, signerSignatureIndex, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 3, contractAddress: net.land, tokenId: tokenId.toString(), extra: "" }],
      received: [{ assetType: 1, contractAddress: MANA, amount: PRICE.toString(), extra: "", beneficiary: seller.address }],
    } as unknown as Trade;
    const { types, ...typed } = tradeTypedData(unsigned, market) as { types: Record<string, unknown> };
    const { EIP712Domain: _domain, ...rest } = types;
    const signature = await (seller.signTypedData as unknown as (args: object) => Promise<Hex>)({ ...typed, types: rest });
    const buy = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade({ ...unsigned, signature }, buyer.address)]] } as never);
    expect((await send(buyer.address, market.address as Hex, buy)).status).toBe("reverted");
    expect((await send(seller.address, net.land as Hex, encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [market.address as Hex, true] }))).status).toBe("success");
    expect((await send(buyer.address, market.address as Hex, buy)).status).toBe("success");
    expect(await read<Hex>(net.land, "ownerOf", [tokenId])).toBe(buyer.address);
  });

  const WEARABLE = soldCollections(1)[2]!;
  const takes: [string, () => Promise<{ contract: Hex; tokenId: bigint; extra: Hex }>][] = [
    ["a parcel", async () => ({ contract: net.land as Hex, tokenId: await read<bigint>(net.land, "encodeTokenId", [62n, 62n]), extra: "0x" })],
    ["an Estate of 100 parcels", async () => ({ contract: net.estate as Hex, tokenId: 6414n, extra: await read<Hex>(net.estate, "getFingerprintV2", [6414n]) })],
    ["a wearable", async () => ({ contract: WEARABLE as Hex, tokenId: await read<bigint>(WEARABLE, "tokenByIndex", [0n]), extra: "0x" })],
  ];
  const [newest, ...older] = deployedOffChainMarketplaces(1);
  it.each([...takes.map(([what, take]) => [what, newest!, take, true] as const), ...older.map((market) => [`nothing on the paused ${market.address}`, market, takes[0]![1], false] as const)])("should sell %s", { timeout: 600_000 }, async (what, market, take, sells) => {
    const { contract, tokenId, extra } = await take();
    const key = privateKeyToAccount(generatePrivateKey());
    const account = key.address.toLowerCase() as Hex;
    const records = memoryRecords();
    const lock = queueLock();
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));
    const wallet = managedShopProvider(
      account,
      async () => Promise.reject(new Error("never the everyday signer")),
      async () => Promise.reject(new Error("never the everyday check")),
      createEthereumSender({ buildChainId: () => 1, now: Date.now, sleep, lock, records, signer: async () => ({ address: account, signTransaction: (tx) => key.signTransaction({ type: "eip1559", ...tx }) }), held: () => true }),
    );
    const store = (action: EthereumAction) =>
      new EthereumPurchaseStore({ kind: "action", chainId: 1, action, item: { name: what, kind: "LAND" } }, { chainId: 1, account, provider: () => wallet, records, lock, turn: pageTurn(), signedIn: () => true, now: Date.now, sleep });
    const run = async (action: EthereumAction, done: string) => {
      const s = store(action);
      await s.refresh();
      expect(s.snapshot().review).not.toBeNull();
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: done } });
      return (await chain.getTransactionReceipt({ hash: records.read(account).at(-1)!.hash })).gasUsed;
    };

    const owner = await read<Hex>(contract, "ownerOf", [tokenId]);
    expect((await send(owner, contract, encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [owner, account, tokenId] }))).status).toBe("success");
    await test.setBalance({ address: account, value: 10n ** 18n });

    const { contractSignatureIndex, signerSignatureIndex } = await readSignatureIndexes(market, buyer.address);
    const unsigned = {
      id: "offer",
      type: "bid",
      network: "ETHEREUM",
      chainId: 1,
      contract: market.address,
      signer: buyer.address,
      signature: "0x",
      checks: { uses: 1, expiration: Date.now() + 86_400_000 * 30, effective: Date.now() - 86_400_000, salt: `0x${"5a".repeat(32)}`, contractSignatureIndex, signerSignatureIndex, allowedRoot: "0x", externalChecks: [] },
      sent: [{ assetType: 1, contractAddress: MANA, amount: PRICE.toString(), extra: "" }],
      received: [{ assetType: 3, contractAddress: contract, tokenId: tokenId.toString(), extra: extra === "0x" ? "" : extra, beneficiary: buyer.address }],
    } as unknown as Trade;
    const typed = tradeTypedData(unsigned, market) as { types: Record<string, unknown> };
    const { EIP712Domain: _domain, ...types } = typed.types;
    const signature = await (buyer.signTypedData as unknown as (args: object) => Promise<Hex>)({ ...typed, types });
    const trade = onChainTrade({ ...unsigned, signature }, account) as unknown as OnChainTrade;

    const marketplace = market.address.toLowerCase();
    const accept: EthereumAction = { name: "acceptOffer", args: { marketplace, token: { contract: contract.toLowerCase(), tokenId }, price: PRICE, trade } };
    if (!sells) {
      const s = store(accept);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected" } });
      expect(records.read(account)).toEqual([]);
      return;
    }
    if (what === "a parcel") {
      // What the guard refuses before the permission is paid for (`isContractSignature`): each is the buyer's own signature,
      // which the contract refuses for how it is written, not for the permission missing.
      const refusal = async (written: Hex) => {
        const data = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[{ ...trade, signature: written }]] } as never);
        return chain.call({ account, to: market.address as Hex, data }).then(() => "none", (e: unknown) => /0x[0-9a-f]{8}\b|reverted[^\n]*/i.exec(String((e as { details?: string }).details ?? e))?.[0] ?? String(e));
      };
      const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
      const last = signature.slice(-2);
      const twin = `${signature.slice(0, 66)}${(order - BigInt(`0x${signature.slice(66, 130)}`)).toString(16).padStart(64, "0")}${last === "1b" ? "1c" : "1b"}` as Hex;
      const [good, zero, high] = await Promise.all([refusal(signature), refusal(`${signature.slice(0, -2)}${last === "1b" ? "00" : "01"}` as Hex), refusal(twin)]);
      console.info(`refusals: as signed ${good}; v 0 or 1 ${zero}; high s ${high}`);
      // InvalidSignature().
      expect([zero, high]).toEqual([expect.stringContaining("0x8baa579f"), expect.stringContaining("0x8baa579f")]);
      expect(good).not.toContain("0x8baa579f");
    }
    const allowed = await run({ name: "allowSales", args: { owner: account, collection: contract.toLowerCase(), marketplace } }, "allowed");
    const sold = await run(accept, "sold");
    const got = await read<bigint>(MANA, "balanceOf", [account]);
    console.info(`${what} on ${marketplace}: allow ${allowed}, accept ${sold} gas, the seller got ${got}`);
    expect((await read<string>(contract, "ownerOf", [tokenId])).toLowerCase()).toBe(buyer.address.toLowerCase());
    expect(got).toBeGreaterThan((PRICE * 90n) / 100n);
    expect(got).toBeLessThanOrEqual(PRICE);
    expect(sold * 3n).toBeLessThan(actionGasLimit(accept, "osaka") * 2n);
  });
});
