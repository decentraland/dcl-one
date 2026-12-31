// The purchase steps' gas ceilings against Ethereum mainnet as it stands: a fork (ETH_FORK_RPC_URL, an anvil started
// with --fork-url on mainnet), a fresh buyer holding MANA and allowing each venue, and each venue's purchase estimated
// against listings open now (read from the public Marketplace API). Each estimate with its margin must fit the ceiling
// the review confirms before the approve lands. Skipped unless ETH_FORK_RPC_URL is set: it needs a fork and the
// network, so CI leaves it out and a person runs it before changing a ceiling.
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, type Hex } from "viem";
import { mainnet } from "viem/chains";
import { describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, LEGACY_MARKETPLACE, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { type OnChainTrade } from "@shop/market/lib/sendIntent";
import { controllerAbi } from "@shop/names/mana";
import { buyGasLimit, nameGasLimit } from "@shop/market/lib/gasLimits";
import { GAS_MARGIN_PCT } from "./purchase";

const FORK = process.env.ETH_FORK_RPC_URL;
const API = "https://marketplace-api.decentraland.org/v1";
const BUYER = "0x00000000000000000000000000000000000b0b01" as Hex;
/** A MANA holder on mainnet that funds the buyer on the fork. */
const MANA_HOLDER = "0xF977814e90dA44bFA03b6295A0616a897441aceC" as Hex;
const net = landNetwork(1);
const MANA = manaToken(1).address as Hex;
const LEGACY = LEGACY_MARKETPLACE[1]!.address as Hex;
const LEGACY_ABI = parseAbi(["function executeOrder(address,uint256,uint256)", "function safeExecuteOrder(address,uint256,uint256,bytes)"]);
const ESTATE_ABI = parseAbi(["function getFingerprintV2(uint256) view returns (bytes32)"]);

type ApiOrder = { contractAddress: string; tokenId: string; price: string; marketplaceAddress: string; tradeId: string };
type ApiTrade = {
  signer: Hex;
  signature: Hex;
  contract: Hex;
  checks: { uses: number; expiration: number; effective: number; salt: string; contractSignatureIndex: number; signerSignatureIndex: number; allowedRoot: string };
  sent: { assetType: number; contractAddress: Hex; tokenId: string; extra: string }[];
  received: { assetType: number; contractAddress: Hex; amount: string; extra: string; beneficiary: Hex }[];
};

const pad = (hex: string) => `0x${(hex.startsWith("0x") ? hex.slice(2) : hex).padStart(64, "0")}` as Hex;
const seconds = (ms: number) => BigInt(Math.floor(ms / 1000));
const withMargin = (gas: bigint) => (gas * GAS_MARGIN_PCT + 99n) / 100n;

function onChain(trade: ApiTrade): OnChainTrade {
  return {
    signer: trade.signer,
    signature: trade.signature,
    checks: {
      uses: BigInt(trade.checks.uses),
      expiration: seconds(trade.checks.expiration),
      effective: seconds(trade.checks.effective),
      salt: pad(trade.checks.salt),
      contractSignatureIndex: BigInt(trade.checks.contractSignatureIndex),
      signerSignatureIndex: BigInt(trade.checks.signerSignatureIndex),
      allowedRoot: pad(trade.checks.allowedRoot || "0x"),
      allowedProof: [],
      externalChecks: [],
    },
    sent: trade.sent.map((a) => ({ assetType: BigInt(a.assetType), contractAddress: a.contractAddress, value: BigInt(a.tokenId), beneficiary: BUYER, extra: (a.extra || "0x") as Hex })),
    received: trade.received.map((a) => ({ assetType: BigInt(a.assetType), contractAddress: a.contractAddress, value: BigInt(a.amount), beneficiary: a.beneficiary, extra: (a.extra || "0x") as Hex })),
  };
}

async function openOrders(query: string): Promise<ApiOrder[]> {
  const body = (await (await fetch(`${API}/orders?status=open&first=5&${query}`)).json()) as { data?: ApiOrder[] };
  return body.data ?? [];
}

describe.skipIf(!FORK)("the purchase steps' gas ceilings on a mainnet fork", () => {
  const test = createTestClient({ chain: mainnet, mode: "anvil", transport: http(FORK) });
  const chain = createPublicClient({ chain: mainnet, transport: http(FORK) });
  const allowed = new Set<string>();

  async function send(from: Hex, to: Hex, data: Hex) {
    await test.impersonateAccount({ address: from });
    const hash = (await test.request({ method: "eth_sendTransaction", params: [{ from, to, data }] } as never)) as Hex;
    await test.mine({ blocks: 1 });
    expect((await chain.waitForTransactionReceipt({ hash })).status).toBe("success");
  }

  async function estimate(spender: Hex, to: Hex, data: Hex): Promise<bigint> {
    if (!allowed.has(spender)) {
      await send(BUYER, MANA, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender, 10n ** 30n] }));
      allowed.add(spender);
    }
    return chain.estimateGas({ account: BUYER, to, data });
  }

  it("should fit every open venue's purchase under its limit", { timeout: 300_000 }, async () => {
    await test.setBalance({ address: BUYER, value: 10n ** 19n });
    await test.setBalance({ address: MANA_HOLDER, value: 10n ** 19n });
    await send(MANA_HOLDER, MANA, encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [BUYER, 10n ** 24n] }));
    const measured: Record<string, bigint> = {};
    /** The limit of each, by the rules a fork of mainnet runs today. */
    const limits: Record<string, bigint> = { legacy: buyGasLimit("legacy", null, "osaka"), trade: buyGasLimit("trade", null, "osaka"), name: nameGasLimit("osaka") };
    const estateLimit = async (tokenId: string) => buyGasLimit("legacy", await chain.readContract({ address: net.estate, abi: parseAbi(["function getEstateSize(uint256) view returns (uint256)"]), functionName: "getEstateSize", args: [BigInt(tokenId)] }), "osaka");

    const legacy = await openOrders(`marketplaceAddress=${LEGACY}&contractAddress=${net.land}`);
    if (legacy[0]) measured.legacy = await estimate(LEGACY, LEGACY, encodeFunctionData({ abi: LEGACY_ABI, functionName: "executeOrder", args: [net.land, BigInt(legacy[0].tokenId), BigInt(legacy[0].price)] }));

    const estate = await openOrders(`marketplaceAddress=${LEGACY}&contractAddress=${net.estate}`);
    if (estate[0]) {
      limits.estate = await estateLimit(estate[0].tokenId);
      const fingerprint = await chain.readContract({ address: net.estate, abi: ESTATE_ABI, functionName: "getFingerprintV2", args: [BigInt(estate[0].tokenId)] });
      measured.estate = await estimate(LEGACY, LEGACY, encodeFunctionData({ abi: LEGACY_ABI, functionName: "safeExecuteOrder", args: [net.estate, BigInt(estate[0].tokenId), BigInt(estate[0].price), fingerprint] }));
    }

    for (const contract of [net.land, net.estate]) {
      const listed = (await openOrders(`contractAddress=${contract}`)).find((o) => o.tradeId);
      if (!listed) continue;
      const trade = ((await (await fetch(`${API}/trades/${listed.tradeId}`)).json()) as { data: ApiTrade }).data;
      const gas = await estimate(trade.contract, trade.contract, encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[onChain(trade)]] } as never));
      measured.trade = measured.trade && measured.trade > gas ? measured.trade : gas;
    }

    measured.name = await estimate(net.nameController, net.nameController, encodeFunctionData({ abi: controllerAbi, functionName: "register", args: [`gasprobe${Date.now() % 1_000_000}`, BUYER] }));

    for (const [venue, gas] of Object.entries(measured)) {
      expect(withMargin(gas), venue).toBeLessThanOrEqual(limits[venue]!);
    }
    expect(Object.keys(measured)).toContain("name");
  });
});
