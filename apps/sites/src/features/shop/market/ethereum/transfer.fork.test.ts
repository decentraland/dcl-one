// The whole way of a token an email account gives away on Ethereum, on a fork of mainnet (ETH_FORK_RPC_URL, an anvil started
// with --fork-url on mainnet): the real store, sender and signer with a key made for the run, against the deployed LAND,
// Estates and wearables. Each kind goes to an account and to a Safe, and to no contract that can't hold it; every
// collection the guard lists sends one of its tokens, and it lists every one with tokens that the public Marketplace API
// knows; an Estate goes only with the parcels reviewed; and of two transfers of one token, the one that is mined is the one
// that is told. Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { isSendable } from "@shop/market/lib/sendable";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setShopRpc } from "../lib/rpc";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";
import type { EthereumPurchase } from "./venue";

const FORK = process.env.ETH_FORK_RPC_URL;
const API = "https://marketplace-api.decentraland.org/v1";
const net = landNetwork(1);
const SAFE = "0x89214c8ca9a49e60a3bfa8e00544f384c93719b1";
/** Wrapped ether: a contract of nobody's here, which takes no token. */
const NO_RECEIVER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ABI = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function transferFrom(address,address,uint256)",
  "function encodeTokenId(int256,int256) view returns (uint256)",
  "function getFingerprintV2(uint256) view returns (bytes32)",
  "function getEstateSize(uint256) view returns (uint256)",
  "function estateLandIds(uint256,uint256) view returns (uint256)",
  "function transferLand(uint256,uint256,address)",
]);
type Token = { contract: Hex; tokenId: bigint; fingerprint: Hex | null };

describe.skipIf(!FORK)("a token given away by an email account, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK, { timeout: 120_000 }) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK, { timeout: 120_000 }) });
  const key = privateKeyToAccount(generatePrivateKey());
  const account = key.address.toLowerCase();
  const somebody = () => privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  let records = memoryRecords();
  let clock = 0;
  let before: Hex;

  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const read = (contract: string, functionName: "ownerOf" | "encodeTokenId" | "getFingerprintV2" | "getEstateSize" | "estateLandIds", args: readonly bigint[]) =>
    chain.readContract({ address: contract as Hex, abi: ABI, functionName, args } as never) as Promise<unknown>;
  const ownerOf = async ({ contract, tokenId }: Token) => ((await read(contract, "ownerOf", [tokenId])) as string).toLowerCase();

  const store = (token: Token, to: string) => {
    const lock = queueLock();
    const now = () => Date.now() + clock;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));
    const wallet = managedShopProvider(
      account,
      async () => Promise.reject(new Error("never the everyday signer")),
      async () => Promise.reject(new Error("never the everyday check")),
      createEthereumSender({ buildChainId: () => 1, now, sleep, lock, records, signer: async () => ({ address: account, signTransaction: (tx) => key.signTransaction({ type: "eip1559", ...tx }) }), capable: () => true }),
    );
    const purchase: EthereumPurchase = { kind: "transfer", chainId: 1, contractAddress: token.contract, tokenId: token.tokenId.toString(), to, fingerprint: token.fingerprint, item: { name: "a token", kind: "LAND" } };
    return new EthereumPurchaseStore(purchase, { chainId: 1, account, provider: () => wallet, records, lock, turn: pageTurn(), signedIn: () => true, now, sleep });
  };

  /** Sends from an account of the fork. */
  async function send(from: Hex, to: Hex, data: Hex): Promise<boolean> {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 19n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x1e8480" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return (await chain.waitForTransactionReceipt({ hash })).status === "success";
  }
  /** Hands a token of mainnet to the account, whoever has it there. */
  const handOver = async (token: Token) => send((await ownerOf(token)) as Hex, token.contract, encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [(await ownerOf(token)) as Hex, account as Hex, token.tokenId] }));

  const aParcel = async (): Promise<Token> => {
    for (let x = 60n; ; x++) {
      const token: Token = { contract: net.land.toLowerCase() as Hex, tokenId: (await read(net.land, "encodeTokenId", [x, 60n])) as bigint, fingerprint: null };
      if (await handOver(token)) return token;
    }
  };
  const anEstate = async (): Promise<Token> => {
    for (let tokenId = 10n; ; tokenId++) {
      const size = (await read(net.estate, "getEstateSize", [tokenId]).catch(() => 0n)) as bigint;
      if (size < 2n) continue;
      const token: Token = { contract: net.estate.toLowerCase() as Hex, tokenId, fingerprint: (await read(net.estate, "getFingerprintV2", [tokenId])) as Hex };
      if (await handOver(token)) return token;
    }
  };
  type Nfts = { data?: { nft: { tokenId: string } }[] };
  const json = async <T>(url: string) => (await (await fetch(url)).json()) as T;
  /** A token of a collection that somebody has on the fork; null when the API knows none. */
  const aWearable = async (contract: string): Promise<Token | null> => {
    const found = await json<Nfts>(`${API}/nfts?first=20&contractAddress=${contract}&network=ETHEREUM&sortBy=newest`);
    for (const { nft } of found.data ?? []) {
      const token: Token = { contract: contract as Hex, tokenId: BigInt(nft.tokenId), fingerprint: null };
      if (await ownerOf(token).then((owner) => BigInt(owner) !== 0n, () => false)) if (await handOver(token)) return token;
    }
    return null;
  };

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    await test.setBalance({ address: key.address, value: 10n ** 20n });
  });
  beforeEach(async () => {
    records = memoryRecords();
    clock = 0;
    before = await test.snapshot();
  });
  afterEach(async () => {
    await test.setAutomine(true);
    await test.revert({ id: before });
  });

  describe.each<[string, () => Promise<Token | null>]>([
    ["LAND", aParcel],
    ["an Estate", anEstate],
    ["a wearable", () => aWearable("0x32b7495895264ac9d0b12d32afd435453458b1c6")],
  ])("%s", (_, take) => {
    it.each([
      ["an account", null, false],
      ["a Safe", SAFE, true],
    ])("should go to %s in one transaction", { timeout: 300_000 }, async (_name, at, contract) => {
      const token = (await take())!;
      const to = at ?? somebody();
      const s = store(token, to);
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["transfer"], transfer: { to, contract, earlier: [] } });
      expect(await s.confirm()).toBe(true);
      expect(await ownerOf(token)).toBe(to);
      const { gasUsed } = await chain.getTransactionReceipt({ hash: records.read(account)[0]!.hash });
      console.info(`to ${_name}: ${gasUsed} gas`);
      // Opened again, there is nothing left to give.
      expect(await store(token, to).refresh()).toBe(true);
    });

    it("should not go to a contract that can't hold it", { timeout: 300_000 }, async () => {
      const token = (await take())!;
      const s = store(token, NO_RECEIVER);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "cannot-receive" } });
      expect(records.read(account)).toEqual([]);
      expect(await ownerOf(token)).toBe(account);
    });
  });

  it("should send a token of every collection it lists, and list every one that has tokens", { timeout: 1_200_000 }, async () => {
    const contracts = (await json<{ data: { name: string; address: string; category: string; chainId: number }[] }>(`${API}/contracts?first=1000&network=ETHEREUM`)).data.filter((c) => c.chainId === 1 && c.category === "wearable");
    const went: string[] = [];
    for (const { name, address } of contracts) {
      const token = await aWearable(address.toLowerCase());
      expect(isSendable(address, 1), name).toBe(token !== null);
      if (!token) continue;
      const to = somebody();
      const s = store(token, to);
      await s.refresh();
      expect(await s.confirm(), name).toBe(true);
      expect(await ownerOf(token), name).toBe(to);
      went.push(name);
    }
    console.info(`${went.length} of ${contracts.length} collections sent a token`);
    expect(went).toHaveLength(41);
  });

  it("should not give an Estate with no parcels", { timeout: 300_000 }, async () => {
    const estate = await anEstate();
    const size = (await read(net.estate, "getEstateSize", [estate.tokenId])) as bigint;
    for (let left = size; left > 0n; left--) {
      const land = (await read(net.estate, "estateLandIds", [estate.tokenId, 0n])) as bigint;
      expect(await send(account as Hex, net.estate as Hex, encodeFunctionData({ abi: ABI, functionName: "transferLand", args: [estate.tokenId, land, somebody() as Hex] }))).toBe(true);
    }
    const s = store({ ...estate, fingerprint: (await read(net.estate, "getFingerprintV2", [estate.tokenId])) as Hex }, somebody());
    await s.refresh();
    expect(s.snapshot().send).toMatchObject({ cause: "estate-empty" });
  });

  it("should not give an Estate whose parcels changed since the review", { timeout: 300_000 }, async () => {
    const estate = await anEstate();
    const s = store(estate, somebody());
    await s.refresh();
    expect(s.snapshot().review).not.toBeNull();
    const land = (await read(net.estate, "estateLandIds", [estate.tokenId, 0n])) as bigint;
    expect(await send(account as Hex, net.estate as Hex, encodeFunctionData({ abi: ABI, functionName: "transferLand", args: [estate.tokenId, land, somebody() as Hex] }))).toBe(true);
    await s.confirm();
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "estate-changed" });
    expect(await ownerOf(estate)).toBe(account);
    expect(records.read(account)).toEqual([]);
  });

  describe("two transfers of one parcel, the first lost", () => {
    const [ana, beto] = [somebody(), somebody()];
    /** The first one is signed and recorded, and no node ever gets it. */
    async function loseFirst(token: Token): Promise<Hex> {
      let lost: Hex | null = null;
      const real = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        if (!body.includes("eth_sendRawTransaction")) return real(input, init);
        lost = (JSON.parse(body) as { params: Hex[] }).params[0]!;
        throw new Error("offline");
      };
      const first = store(token, ana);
      try {
        await first.refresh();
        void first.confirm();
        for (let i = 0; i < 400 && lost === null; i++) await new Promise((r) => setTimeout(r, 50));
      } finally {
        globalThis.fetch = real;
      }
      first.end();
      expect(lost).not.toBeNull();
      clock += 10 * 60_000;
      return lost!;
    }

    it("should have the second take its place, which the node won't give back", { timeout: 300_000 }, async () => {
      const token = await aParcel();
      const lost = await loseFirst(token);
      const s = store(token, beto);
      await s.refresh();
      expect(s.snapshot().review?.transfer).toEqual({ to: beto, contract: false, earlier: [ana] });
      await test.setAutomine(false);
      const confirmed = s.confirm();
      for (let i = 0; i < 400 && records.read(account).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 500));
      await expect(chain.request({ method: "eth_sendRawTransaction", params: [lost] })).rejects.toThrow(/underpriced/i);
      await test.mine({ blocks: 1 });
      expect(await confirmed).toBe(true);
      expect(await ownerOf(token)).toBe(beto);
    });

    it("should say that the first one arrived when it is the one mined", { timeout: 300_000 }, async () => {
      const token = await aParcel();
      const lost = await loseFirst(token);
      const s = store(token, beto);
      await s.refresh();
      await test.setAutomine(false);
      const confirmed = s.confirm();
      for (let i = 0; i < 400 && records.read(account).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 500));
      await test.dropTransaction({ hash: records.read(account)[1]!.hash });
      await chain.request({ method: "eth_sendRawTransaction", params: [lost] });
      await test.mine({ blocks: 1 });
      expect(await confirmed).toBe(false);
      expect(await ownerOf(token)).toBe(ana);
      expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "dropped" }, wentTo: ana });
    });
  });
});
