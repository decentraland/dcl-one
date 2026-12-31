// What an email account that rents out its LAND sends on Ethereum (`actions.ts`), on a fork of mainnet (ETH_FORK_RPC_URL, an
// anvil started with --fork-url on mainnet): the real store, sender and signer with a key made for the run, against the
// deployed Rentals, LAND and Estate contracts. Its listing is withdrawn, and can't be rented; another is rented, can't be
// taken back until it ends, and then is. It logs the gas each call takes, which its ceiling is set from. Skipped unless
// ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import type { EthereumAction } from "@shop/market/lib/ethereumActions";
import { manaToken } from "@shop/market/lib/contracts";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { PeriodOption } from "@shop/land/rentalTerms";
import { listingPeriods, readRentalNonces, signRental } from "../../land/rentals";
import { createOfferSigner } from "./offerSigner";
import { setShopRpc } from "../lib/rpc";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { memoryRecords, pageTurn, queueLock } from "./testing";

const FORK = process.env.ETH_FORK_RPC_URL;
const net = landNetwork(1);
const MANA = manaToken(1).address as Hex;
const RENTALS = net.rentals as Hex;
const HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const PER_DAY = 10n ** 18n;
const WEEK = 7 * 86_400;
const NOBODY = `0x${"00".repeat(20)}` as Hex;
const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;
const ABI = parseAbi([
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function ownerOf(uint256) view returns (address)",
  "function setApprovalForAll(address,bool)",
  "function transferFrom(address,address,uint256)",
  "function encodeTokenId(int256,int256) view returns (uint256)",
  "function getFingerprintV2(uint256) view returns (bytes32)",
]);

describe.skipIf(!FORK)("an email account that rents out its LAND, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK, { timeout: 300_000 }) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK, { timeout: 300_000 }) });
  const reader = { chainId: 1, call: async (to: string, data: Hex) => (await chain.call({ to: to as Hex, data })).data ?? "0x" };
  const tenant = privateKeyToAccount(generatePrivateKey()).address;
  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  const read = <T,>(contract: string, functionName: "ownerOf" | "encodeTokenId" | "getFingerprintV2", args: readonly bigint[]) => chain.readContract({ address: contract as Hex, abi: ABI, functionName, args } as never) as Promise<T>;
  async function send(from: Hex, to: Hex, data: Hex): Promise<boolean> {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 21n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x4c4b40" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return (await chain.waitForTransactionReceipt({ hash })).status === "success";
  }

  beforeAll(async () => {
    if (!FORK) return;
    await test.setAutomine(true);
    expect(await send(HOLDER, MANA, encodeFunctionData({ abi: ABI, functionName: "transfer", args: [tenant, 100n * PER_DAY] }))).toBe(true);
    expect(await send(tenant, MANA, encodeFunctionData({ abi: ABI, functionName: "approve", args: [RENTALS, 100n * PER_DAY] }))).toBe(true);
  }, 300_000);

  it.each<[string, () => Promise<{ contract: Hex; tokenId: bigint; fingerprint: Hex }>]>([
    ["LAND", async () => ({ contract: net.land as Hex, tokenId: await read<bigint>(net.land, "encodeTokenId", [62n, 62n]), fingerprint: ZERO_WORD })],
    ["an Estate of 100 parcels", async () => ({ contract: net.estate as Hex, tokenId: 6414n, fingerprint: await read<Hex>(net.estate, "getFingerprintV2", [6414n]) })],
  ])("should withdraw the listing of %s, and take it back once its rental ended", { timeout: 600_000 }, async (what, take) => {
    const { contract, tokenId, fingerprint } = await take();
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
      createOfferSigner({ buildChainId: () => 1, held: () => true, sign: (typed) => key.signTypedData(typed as never) }),
    );
    const store = (action: EthereumAction) =>
      new EthereumPurchaseStore({ kind: "action", chainId: 1, action, item: { name: what, kind: "LAND" } }, { chainId: 1, account, provider: () => wallet, records, lock, turn: pageTurn(), signedIn: () => true, now: Date.now, sleep });
    const held = async () => {
      const rental = (await chain.readContract({ address: RENTALS, abi: RENTALS_ABI, functionName: "getRental", args: [contract, tokenId] })) as readonly [string, string, bigint];
      const index = (await chain.readContract({ address: RENTALS, abi: RENTALS_ABI, functionName: "getAssetIndex", args: [contract, tokenId, account] })) as bigint;
      return { until: rental[2], index };
    };
    /** Signs a week's listing, and answers the call that rents it. */
    const list = async (): Promise<Hex> => {
      const nonces = await readRentalNonces(reader as never, { contractAddress: contract, tokenId: tokenId.toString() }, account);
      const expiration = Date.now() + 90 * 86_400_000;
      const intent = confirmIntent({ kind: "rentalListing" as const, account, chainId: 1 as const, contract, tokenId, pricePerDay: PER_DAY, days: [7], expiresAtMs: expiration, indexes: [BigInt(nonces[0]), BigInt(nonces[1]), BigInt(nonces[2])] as const });
      const { signature } = await signRental({ provider: intentProvider(wallet, intent, () => true), review: { live: () => true, seen: undefined }, account, asset: { chainId: 1, contractAddress: contract, tokenId: tokenId.toString() }, periods: listingPeriods("1", [PeriodOption.ONE_WEEK]), expiresAt: expiration, nonces });
      const listing = { signer: account, contractAddress: contract, tokenId, expiration: BigInt(Math.trunc(expiration / 1000)), indexes: nonces.map(BigInt), pricePerDay: [PER_DAY], maxDays: [7n], minDays: [7n], target: NOBODY, signature };
      return encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [listing, tenant, 0n, 7n, fingerprint] } as never);
    };
    const SOON = () => BigInt(Math.trunc(Date.now() / 1000)) + 90n * 86_400n;
    const gasOf = async () => (await chain.getTransactionReceipt({ hash: records.read(account).at(-1)!.hash })).gasUsed;

    const owner = await read<Hex>(contract, "ownerOf", [tokenId]);
    expect(await send(owner, contract, encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [owner, account, tokenId] }))).toBe(true);
    const older = await list();
    expect(await send(tenant, RENTALS, older)).toBe(false);
    const allow = store({ name: "allowRentals", args: { owner: account, collection: contract.toLowerCase() } });
    await test.setBalance({ address: account, value: 10n ** 21n });
    await allow.refresh();
    expect(allow.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["allow-rentals"] });
    expect(await allow.confirm()).toBe(true);
    expect(allow.snapshot()).toMatchObject({ done: { kind: "allowed" } });
    console.info(`${what}: allow the Rentals contract: ${await gasOf()} gas`);
    // A listing signed before the permission can be rented from then on, as its review says.
    const allowed = await test.snapshot();
    expect(await send(tenant, RENTALS, older)).toBe(true);
    await test.revert({ id: allowed });

    const first = await list();
    const withdraw = store({ name: "withdrawRental", args: { lessor: account, contract, tokenId, ...(await held()), expiresAt: SOON() } });
    await withdraw.refresh();
    expect(withdraw.snapshot().review).toMatchObject({ price: 0n, approve: null, steps: ["unlist"] });
    expect(await withdraw.confirm()).toBe(true);
    console.info(`${what}: withdraw a rental listing: ${await gasOf()} gas`);
    expect(await send(tenant, RENTALS, first)).toBe(false);

    const second = await list();
    const before = await held();
    expect(await send(tenant, RENTALS, second)).toBe(true);
    // The withdrawal the page read before that says that somebody rented it.
    const late = store({ name: "withdrawRental", args: { lessor: account, contract, tokenId, ...before, expiresAt: SOON() } });
    await late.refresh();
    expect(late.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "rented" } });

    const { until } = await held();
    const again = await list();
    const back: EthereumAction = { name: "takeBack", args: { lessor: account, contract, tokenId, until } };
    const early = store(back);
    await early.refresh();
    expect(early.snapshot().review).toBeNull();
    await test.increaseTime({ seconds: WEEK + 60 });
    await test.mine({ blocks: 1 });
    // Still in the contract, it is listed again and rented with no permission of its own.
    const kept = await test.snapshot();
    await send(account, contract, encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [RENTALS, false] }));
    expect(await send(tenant, RENTALS, again)).toBe(true);
    await test.revert({ id: kept });
    const s = store(back);
    await s.refresh();
    expect(await s.confirm()).toBe(true);
    console.info(`${what}: take it back: ${await gasOf()} gas`);
    expect(s.snapshot()).toMatchObject({ done: { kind: "taken-back" } });
    expect((await read<string>(contract, "ownerOf", [tokenId])).toLowerCase()).toBe(account);
  });
});
