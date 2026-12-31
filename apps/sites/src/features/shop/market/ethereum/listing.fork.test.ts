// A listing an email account signs on Ethereum (`offerSigner.ts`), on a fork of mainnet (ETH_FORK_RPC_URL, an anvil started
// with --fork-url on mainnet): signed by the real in-app wallet, check and builder with a key made for the run, and bought by
// another account from the deployed marketplace. A parcel, an Estate and a wearable change hands for the MANA it names.
// Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network, so a person runs it.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { afterAll, describe, expect, it } from "vitest";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { landNetwork } from "@shop/land/contracts";
import { latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { soldCollections } from "@shop/market/lib/sendable";
import { setShopRpc } from "../lib/rpc";
import { createManaListing, onChainTrade } from "../lib/trades";
import { createOfferSigner } from "./offerSigner";

const FORK = process.env.ETH_FORK_RPC_URL;
const net = landNetwork(1);
const MANA = manaToken(1).address as Hex;
const MARKET = latestOffChainMarketplace(1).address as Hex;
const WEARABLE = soldCollections(1)[2]! as Hex;
const HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const PRICE = 100n * 10n ** 18n;
const ABI = parseAbi([
  "function transfer(address,uint256) returns (bool)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function setApprovalForAll(address,bool)",
  "function transferFrom(address,address,uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function encodeTokenId(int256,int256) view returns (uint256)",
  "function getFingerprintV2(uint256) view returns (bytes32)",
]);
const encode = (functionName: string, args: readonly unknown[]) => encodeFunctionData({ abi: ABI, functionName, args } as never);

describe.skipIf(!FORK)("a listing an email account signs, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK, { timeout: 300_000 }) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK, { timeout: 300_000 }) });
  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));
  const read = <T,>(address: Hex, functionName: string, args: readonly unknown[]) => chain.readContract({ address, abi: ABI, functionName, args } as never) as Promise<T>;
  async function send(from: Hex, to: Hex, data: Hex) {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 21n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: "0x5b8d80" }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    return (await chain.waitForTransactionReceipt({ hash })).status;
  }

  it.each<[string, Hex, () => Promise<bigint>]>([
    ["a parcel", net.land as Hex, () => read<bigint>(net.land as Hex, "encodeTokenId", [62n, 62n])],
    ["an Estate of 100 parcels", net.estate as Hex, async () => 6414n],
    ["a wearable", WEARABLE, () => read<bigint>(WEARABLE, "tokenByIndex", [0n])],
  ])("should sell %s to whoever takes it", { timeout: 300_000 }, async (_, contract, id) => {
    const tokenId = await id();
    const key = privateKeyToAccount(generatePrivateKey());
    const account = key.address.toLowerCase() as Hex;
    const buyer = privateKeyToAccount(generatePrivateKey()).address;
    const owner = await read<Hex>(contract, "ownerOf", [tokenId]);
    expect(await send(owner, contract, encode("transferFrom", [owner, account, tokenId]))).toBe("success");
    expect(await send(account, contract, encode("setApprovalForAll", [MARKET, true]))).toBe("success");
    expect(await send(HOLDER, MANA, encode("transfer", [buyer, PRICE]))).toBe("success");
    expect(await send(buyer, MANA, encode("approve", [MARKET, PRICE]))).toBe("success");

    const never = async () => Promise.reject(new Error("never the everyday signer"));
    const wallet = managedShopProvider(account, never, never, undefined, createOfferSigner({ buildChainId: () => 1, held: () => true, sign: (typed) => key.signTypedData(typed as never) }));
    const fingerprint = contract === net.estate ? await read<Hex>(contract, "getFingerprintV2", [tokenId]) : undefined;
    const expiresAtMs = (Number((await chain.getBlock()).timestamp) + 30 * 86_400) * 1000;
    const intent = confirmIntent({ kind: "listing" as const, account, chainId: 1 as const, asset: { kind: "token" as const, contract, tokenId, ...(fingerprint ? { extra: fingerprint } : {}) }, price: { kind: "mana" as const, wei: PRICE }, beneficiary: account, uses: 1, expiresAtMs });
    const made = await createManaListing({ provider: intentProvider(wallet, intent, () => true), review: { live: () => true, seen: undefined }, nft: { contractAddress: contract, tokenId: tokenId.toString(), chainId: 1 }, priceWei: PRICE, expiresAtMs, fingerprint }, { now: () => Date.now() - 86_400_000 });

    const trade = onChainTrade({ ...made, id: "listing", contract: MARKET }, buyer);
    expect(await send(buyer, MARKET, encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[trade]] } as never))).toBe("success");
    expect((await read<Hex>(contract, "ownerOf", [tokenId])).toLowerCase()).toBe(buyer.toLowerCase());
    const got = await read<bigint>(MANA, "balanceOf", [account]);
    expect(got).toBeGreaterThan((PRICE * 90n) / 100n);
    expect(got).toBeLessThanOrEqual(PRICE);
  });
});
