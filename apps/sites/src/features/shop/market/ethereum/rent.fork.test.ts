// The whole way of a rent an email account makes on Ethereum, on a fork of mainnet (ETH_FORK_RPC_URL, an anvil started with
// --fork-url on mainnet): the real store, sender and signer with a key made for the run, against the deployed Rentals, LAND and
// Estate contracts. A lessor made for the run lists a parcel and Estates of 100 and 2,001 parcels; the account rents each with
// MANA's approve and then the accept, whose gas is estimated once the approve has landed; it is the tenant after, it or the
// address it names can deploy to it, and a page opened again later says it is rented. A listing the lessor cancelled
// is told as ended, with nothing sent. Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person
// runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RentalListing } from "@catalyst-api/market/RentalListing";
import { landNetwork } from "@shop/land/contracts";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import { manaToken } from "@shop/market/lib/contracts";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { readRentalNonces, rentalTypedData } from "../../land/rentals";
import { setShopRpc } from "../lib/rpc";
import { EthereumPurchaseStore, SETTLED_RECENT_MS } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";
import type { EthereumPurchase } from "./venue";

const FORK = process.env.ETH_FORK_RPC_URL;
const net = landNetwork(1);
const MANA = manaToken(1).address as Hex;
/** An exchange's wallet that holds MANA on mainnet. */
const HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
/** Estates of 100 and 2,001 parcels on mainnet. */
const ESTATE_100 = 6414n;
const ESTATE_2001 = 1769n;
const PER_DAY = 10n ** 18n;
const ABI = parseAbi([
  "function transfer(address,uint256) returns (bool)",
  "function ownerOf(uint256) view returns (address)",
  "function setApprovalForAll(address,bool)",
  "function transferFrom(address,address,uint256)",
  "function encodeTokenId(int256,int256) view returns (uint256)",
  "function getEstateSize(uint256) view returns (uint256)",
  "function getFingerprintV2(uint256) view returns (bytes32)",
  "function updateOperator(uint256) view returns (address)",
]);
type Asset = { contract: Hex; tokenId: bigint; parcels: number; fingerprint: Hex | null };

describe.skipIf(!FORK)("a rent by an email account, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK, { timeout: 300_000 }) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK, { timeout: 300_000 }) });
  const reader = { chainId: 1, call: async (to: string, data: Hex) => (await chain.call({ to: to as Hex, data })).data ?? "0x" };
  const key = privateKeyToAccount(generatePrivateKey());
  const account = key.address.toLowerCase();
  let records = memoryRecords();
  let clock = 0;
  let before: Hex;

  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const read = <T,>(contract: string, functionName: "ownerOf" | "encodeTokenId" | "getEstateSize" | "getFingerprintV2" | "updateOperator", args: readonly bigint[]) =>
    chain.readContract({ address: contract as Hex, abi: ABI, functionName, args } as never) as Promise<T>;

  /** Sends from an account of the fork. */
  async function send(from: Hex, to: Hex, data: Hex): Promise<boolean> {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 21n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x1c9c380" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return (await chain.waitForTransactionReceipt({ hash })).status === "success";
  }

  /** Hands `asset` to a lessor made for the run, who lets the Rentals contract move it and signs a week's listing. */
  async function listed(asset: Asset, lessor = privateKeyToAccount(generatePrivateKey())): Promise<RentalListing> {
    const me = lessor.address.toLowerCase() as Hex;
    const owner = await read<Hex>(asset.contract, "ownerOf", [asset.tokenId]);
    expect(await send(owner, asset.contract, encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [owner, me, asset.tokenId] }))).toBe(true);
    expect(await send(me, asset.contract, encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [net.rentals as Hex, true] }))).toBe(true);
    const nonces = await readRentalNonces(reader as never, { contractAddress: asset.contract, tokenId: asset.tokenId.toString() }, me);
    const periods = [{ minDays: 7, maxDays: 7, pricePerDay: PER_DAY.toString() }];
    const expiration = Date.now() + 30 * 86_400_000;
    const typed = rentalTypedData(1, { signer: me, contractAddress: asset.contract, tokenId: asset.tokenId.toString(), expiration, nonces, periods });
    const { EIP712Domain: _domain, ...types } = typed.types;
    const sign = lessor.signTypedData as unknown as (args: object) => Promise<Hex>;
    const signature = await sign({ domain: typed.domain, types, primaryType: "Listing", message: typed.message });
    return {
      id: "fork",
      nftId: "fork",
      category: asset.parcels > 0 ? "estate" : "parcel",
      searchText: "",
      network: "ETHEREUM",
      chainId: 1,
      expiration,
      signature,
      nonces,
      tokenId: asset.tokenId.toString(),
      contractAddress: asset.contract.toLowerCase(),
      rentalContractAddress: net.rentals.toLowerCase(),
      lessor: me,
      tenant: null,
      status: "open",
      createdAt: 0,
      updatedAt: 0,
      startedAt: null,
      periods,
      target: "0x0000000000000000000000000000000000000000",
      rentedDays: null,
    };
  }

  const store = (rental: RentalListing, asset: Asset, operator?: string) => {
    const lock = queueLock();
    const now = () => Date.now() + clock;
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));
    const wallet = managedShopProvider(
      account,
      async () => Promise.reject(new Error("never the everyday signer")),
      async () => Promise.reject(new Error("never the everyday check")),
      createEthereumSender({ buildChainId: () => 1, now, sleep, lock, records, signer: async () => ({ address: account, signTransaction: (tx) => key.signTransaction({ type: "eip1559", ...tx }) }), held: () => true }),
    );
    const purchase: EthereumPurchase = {
      kind: "rent",
      rental,
      index: 0,
      days: 7,
      ...(operator ? { operator } : {}),
      ...(asset.parcels > 0 ? { fingerprint: asset.fingerprint, parcels: asset.parcels } : {}),
      item: { name: "a rental", kind: asset.parcels > 0 ? "Estate" : "LAND" },
    };
    return new EthereumPurchaseStore(purchase, { chainId: 1, account, provider: () => wallet, records, lock, turn: pageTurn(), signedIn: () => true, now, sleep });
  };

  const aParcel = async (): Promise<Asset> => ({ contract: net.land.toLowerCase() as Hex, tokenId: await read<bigint>(net.land, "encodeTokenId", [61n, 61n]), parcels: 0, fingerprint: null });
  const anEstate = async (tokenId: bigint): Promise<Asset> => ({
    contract: net.estate.toLowerCase() as Hex,
    tokenId,
    parcels: Number(await read<bigint>(net.estate, "getEstateSize", [tokenId])),
    fingerprint: await read<Hex>(net.estate, "getFingerprintV2", [tokenId]),
  });

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    await test.setBalance({ address: key.address, value: 10n ** 20n });
  });
  beforeEach(async () => {
    records = memoryRecords();
    clock = 0;
    before = await test.snapshot();
    expect(await send(HOLDER, MANA, encodeFunctionData({ abi: ABI, functionName: "transfer", args: [account as Hex, 100n * PER_DAY] }))).toBe(true);
  });
  afterEach(async () => {
    await test.setAutomine(true);
    await test.revert({ id: before });
  });

  describe.each<[string, () => Promise<Asset>]>([
    ["LAND", aParcel],
    ["an Estate of 100 parcels", () => anEstate(ESTATE_100)],
    ["an Estate of 2,001 parcels", () => anEstate(ESTATE_2001)],
  ])("%s", (_, take) => {
    it("should be rented for the account with MANA's approve and the accept, and read as rented later", { timeout: 600_000 }, async () => {
      const asset = await take();
      const rental = await listed(asset);
      const s = store(rental, asset);
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ price: 7n * PER_DAY, approve: 7n * PER_DAY, steps: ["approve", "rent"] });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "rented" } });
      const [lessor, tenant, end] = (await chain.readContract({ address: net.rentals as Hex, abi: RENTALS_ABI, functionName: "getRental", args: [asset.contract, asset.tokenId] })) as readonly [string, string, bigint];
      expect([lessor.toLowerCase(), tenant.toLowerCase()]).toEqual([rental.lessor, account]);
      // With no other named, the account is who can deploy to it.
      expect((await read<string>(asset.contract, "updateOperator", [asset.tokenId])).toLowerCase()).toBe(account);
      const gas = await Promise.all(records.read(account).map(async ({ hash }) => (await chain.getTransactionReceipt({ hash })).gasUsed));
      console.info(`${_}: rented until ${end}, gas ${gas.join(" + ")}`);
      // An hour later, with the listing's nonce moved by this rent: still rented, not an ended listing.
      await test.increaseTime({ seconds: 3_600 });
      await test.mine({ blocks: 1 });
      clock += 3_600_000 + SETTLED_RECENT_MS;
      const again = store(rental, asset);
      await again.refresh();
      expect(again.snapshot()).toMatchObject({ review: null, send: null, done: { kind: "rented" } });
    });

    it("should let the address the account names deploy to it, not the account", { timeout: 600_000 }, async () => {
      const asset = await take();
      const rental = await listed(asset);
      const other = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
      const s = store(rental, asset, other);
      await s.refresh();
      expect(s.snapshot().review?.rent).toEqual({ operator: other, days: 7, contract: false, onPolygon: false });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "rented" } });
      expect((await read<string>(asset.contract, "updateOperator", [asset.tokenId])).toLowerCase()).toBe(other);
    });

    it("should tell a listing the lessor cancelled as ended, with nothing sent", { timeout: 600_000 }, async () => {
      const asset = await take();
      const lessor = privateKeyToAccount(generatePrivateKey());
      const rental = await listed(asset, lessor);
      await test.setBalance({ address: lessor.address, value: 10n ** 20n });
      expect(await send(lessor.address, net.rentals as Hex, encodeFunctionData({ abi: RENTALS_ABI, functionName: "bumpAssetIndex", args: [asset.contract, asset.tokenId] }))).toBe(true);
      const s = store(rental, asset);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "listing-ended" } });
      expect(records.read(account)).toEqual([]);
    });
  });
});
