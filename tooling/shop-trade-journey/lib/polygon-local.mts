import { erc721Abi, parseEther, type Hex } from "viem";
import { AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { Waiting, type Stops } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { idleTokens, offersOn, tokensOf, tokenRecord, type Token } from "./shop.mts";
import { accepts, MARKETPLACE } from "./stops.mts";
import type { Context, Person } from "./scenarios.mts";
import type { RelayState } from "./polygon-relay.mts";

export const orders = AMOY_TRADE_CONTRACTS[4] as Hex;
export const bids = AMOY_TRADE_CONTRACTS[5] as Hex;
const same = (a: unknown, b: string) => String(a).toLowerCase() === b.toLowerCase();

export async function oldOrder(c: Context, owner: Person, price: string) {
  for (const token of await tokensOf(c.sites, c.item.contract, owner.address)) {
    const row = await tokenRecord(c.sites, token);
    const order = row?.order as { price: string; status: string; marketplaceAddress?: string; tradeId?: string } | null;
    if (same(row?.owner, owner.address) && order?.status === "open" && !order.tradeId && same(order.marketplaceAddress, orders) &&
        order.price === String(parseEther(price))) return token;
  }
  throw new Waiting(owner.name + " needs a local old order for " + price + " MANA");
}

export async function offeredToken(c: Context, legacy = false, owner = c.a, bidder = c.b) {
  for (const t of await idleTokens(c.sites, c.item.contract, owner.address)) {
    const open = await offersOn(c.sites, t);
    if (open?.length !== 1) continue;
    const bid = open[0]! as typeof open[number] & { tradeId?: string; tradeContractAddress?: string; blockchainId?: string };
    if (same(bid.bidder, bidder.address) && bid.price === String(parseEther("1")) &&
        (legacy ? !bid.tradeId && !!bid.blockchainId : bid.tradeId && same(bid.tradeContractAddress, MARKETPLACE))) {
      const holder = await c.chain.readContract({ address: t.contract as Hex, abi: erc721Abi, functionName: "ownerOf", args: [BigInt(t.tokenId)] });
      if (same(holder, owner.address)) return { ...t, bid: legacy ? bid.blockchainId! : bid.id };
    }
  }
  throw new Waiting("One local offer of 1 MANA from " + bidder.name + " on " + owner.name + "'s free wearable");
}

export function acceptsSeed(c: Context, token: Token): Stops {
  return asked => {
    const said = accepts("offer", [{ asset: token, price: "1" }], false)(asked);
    type Leg = { beneficiary: string; contractAddress: string; value: bigint };
    const [trade] = asked.call!.args[0] as [{ signer: string; received: Leg[]; sent: Leg[] }];
    if (!same(asked.by?.from, c.a.address) || !same(trade.signer, c.b.address) || trade.sent.length !== 1 ||
        !same(trade.received[0]!.beneficiary, c.b.address) || !same(trade.sent[0]!.beneficiary, c.a.address))
      throw new Error("The acceptance is not B's exact offer for A's token");
    return said;
  };
}

export async function oneAcceptance(c: Context, token: Token, relay: RelayState, fromBlock: bigint, payer: Hex | null) {
  const { chain, a, b } = c;
  const { hash, signed } = relay;
  if (!payer || !hash || relay.posts !== 1 || signed.length !== 1 || chain.chain.id !== AMOY.chain.id) throw new Error("Missing local acceptance");
  const receipt = await chain.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const tx = await chain.getTransaction({ hash });
  if (receipt.status !== "success" || receipt.transactionHash !== hash || !same(tx.to, MARKETPLACE) || tx.input !== signed[0]!.data ||
      tx.value !== 0n || !same(tx.from, payer) || same(tx.from, a.address) || same(tx.from, b.address)) throw new Error("The relay did not mine the checked acceptance");
  const address = token.contract as Hex;
  const tokenId = BigInt(token.tokenId);
  const toBlock = await chain.getBlockNumber({ cacheTime: 0 });
  if (toBlock < receipt.blockNumber || toBlock - fromBlock > 120n) throw new Error("Unverified local block range");
  const transfers = await chain.getContractEvents({ address, abi: erc721Abi, eventName: "Transfer", args: { tokenId }, fromBlock, toBlock });
  const holder = await chain.readContract({ address, abi: erc721Abi, functionName: "ownerOf", args: [tokenId], blockNumber: toBlock });
  let calls = 0;
  for (let blockNumber = fromBlock; blockNumber <= toBlock; blockNumber++) {
    const block = await chain.getBlock({ blockNumber, includeTransactions: true });
    for (const transaction of block.transactions) {
      if (same(transaction.from, a.address) || same(transaction.from, b.address)) throw new Error("A wallet sent another transaction");
      if (same(transaction.to, MARKETPLACE)) calls++;
    }
  }
  if (calls !== 1 || transfers.length !== 1 || transfers[0]?.transactionHash !== hash || !same(transfers[0].args.from, a.address) ||
      !same(transfers[0].args.to, b.address) || !same(holder, b.address)) throw new Error("Expected one relay transaction and one transfer from A to B");
}
