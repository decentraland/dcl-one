// The pre-approve check against Ethereum mainnet's newest marketplace as it records trades: on a fork
// (ETH_FORK_RPC_URL, an anvil started with --fork-url on mainnet), a listing open now (read from the public Marketplace
// API) reads live; cancelled by its signer it reads ended, and accepted by a buyer it reads sold. With the seller's
// permission off it reads as not selling and the contract refuses the sale, which runs once it is on again. It also logs
// which of the generations' keys the contract wrote. Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the network.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { mainnet } from "viem/chains";
import { afterAll, describe, expect, it } from "vitest";

import { ERC20_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import { setShopRpc } from "../lib/rpc";
import { onChainTrade, type Trade } from "../lib/trades";
import { tradeSignatureKeys, venueOf, venueState, type EthereumPurchase } from "./venue";

const FORK = process.env.ETH_FORK_RPC_URL;
const API = "https://marketplace-api.decentraland.org/v1";
const BUYER = "0x00000000000000000000000000000000000b0b02" as Hex;
const MANA_HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const STATE = parseAbi(["function signatureUses(bytes32) view returns (uint256)", "function cancelledSignatures(bytes32) view returns (bool)"]);

describe.skipIf(!FORK)("the pre-approve check on mainnet's newest marketplace, on a fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK) });
  const market = latestOffChainMarketplace(1).address as Hex;
  if (FORK) setShopRpc(1, FORK);
  afterAll(() => setShopRpc(1, null));

  async function send(from: Hex, to: Hex, data: Hex) {
    await test.impersonateAccount({ address: from });
    await test.setBalance({ address: from, value: 10n ** 19n });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    expect((await chain.waitForTransactionReceipt({ hash })).status).toBe("success");
  }

  async function slots(trade: Trade) {
    const keys = tradeSignatureKeys(onChainTrade(trade, BUYER) as never, market, 1);
    return Promise.all(
      keys.map(async (key, index) => ({
        index,
        uses: await chain.readContract({ address: market, abi: STATE, functionName: "signatureUses", args: [key] }),
        cancelled: await chain.readContract({ address: market, abi: STATE, functionName: "cancelledSignatures", args: [key] }),
      })),
    );
  }

  it("should read a cancelled listing as ended and an accepted one as sold", { timeout: 300_000 }, async () => {
    const orders = (await (await fetch(`${API}/orders?status=open&first=10&contractAddress=${landNetwork(1).land}&marketplaceAddress=${market}`)).json()) as { data?: { tradeId?: string }[] };
    const tradeId = orders.data?.find((o) => o.tradeId)?.tradeId;
    expect(tradeId, "an open listing on the newest marketplace").toBeTruthy();
    const trade = ((await (await fetch(`${API}/trades/${tradeId}`)).json()) as { data: Trade }).data;
    const purchase: EthereumPurchase = { kind: "trade", trade: { ...trade, chainId: 1 }, item: { name: "LAND", kind: "LAND" } };
    const venue = venueOf(purchase, BUYER, 1)!;
    expect(venue).toBeTruthy();
    // viem keeps a block number a few seconds; the check reads the head as it stands.
    const head = async () => chain.getBlockNumber({ cacheTime: 0 });
    expect(await venueState(venue, BUYER, 1, await head(), async () => {})).toMatchObject({ kind: "live" });

    const before = await test.snapshot();
    await send(trade.signer as Hex, market, encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[onChainTrade(trade, BUYER)]] } as never));
    console.info("after cancelSignature, the slots:", JSON.stringify(await slots(trade), (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    expect(await venueState(venue, BUYER, 1, await head(), async () => {})).toEqual({ kind: "ended", cause: "listing-ended" });
    await test.revert({ id: before });

    const price = BigInt(trade.received[0] && "amount" in trade.received[0] ? trade.received[0].amount : "0");
    await send(MANA_HOLDER, manaToken(1).address as Hex, encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [BUYER, price] }));
    await send(BUYER, manaToken(1).address as Hex, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [market, price] }));
    const accept = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChainTrade(trade, BUYER)]] } as never);
    const permit = (on: boolean) => send(trade.signer as Hex, landNetwork(1).land as Hex, encodeFunctionData({ abi: parseAbi(["function setApprovalForAll(address,bool)"]), functionName: "setApprovalForAll", args: [market, on] }));
    await permit(false);
    expect(await venueState(venue, BUYER, 1, await head(), async () => {})).toEqual({ kind: "ended", cause: "not-selling" });
    await expect(chain.call({ account: BUYER, to: market, data: accept })).rejects.toThrow(/revert/i);
    await permit(true);
    expect(await venueState(venue, BUYER, 1, await head(), async () => {})).toMatchObject({ kind: "live" });
    await send(BUYER, market, accept);
    console.info("after accept, the slots:", JSON.stringify(await slots(trade), (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    expect(await venueState(venue, BUYER, 1, await head(), async () => {})).toEqual({ kind: "ended", cause: "sold" });
  });
});
