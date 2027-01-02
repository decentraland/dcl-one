import { type Hex, type Log, encodeFunctionData, hashTypedData, keccak256, maxUint256, pad, toEventSelector, toFunctionSelector, toHex, zeroAddress } from "viem";
import { CALLS } from "./asked.mts";
import { envelope, exactCall, one, same, type Terms } from "./amoy-intent.mts";
import { AMOY } from "./places.mts";
import { planFor } from "./stack-plan.mts";
import { royalties } from "./stack-store.mts";
import { requireTrade as check, type TradePost, type walletDraft } from "./stack-intent.mts";
import type { Rpc } from "./stack-store.mts";

export async function acceptance(order: Terms, draft: ReturnType<typeof walletDraft>, auth: TradePost) {
  const { signature } = auth;
  const [, step] = planFor(order.id);
  const action = step.action;
  check((action === "accept" || action === "resale") && step.packed);
  const t = { ...order, account: order.other, other: order.account, orderHash: keccak256(signature) };
  draft.check(draft.typed);
  draft.checkPost(signature, auth);
  const { checks: c, sent, received } = draft.typed.message;
  const asset = (v: typeof sent[number], beneficiary: Hex) => ({
    assetType: BigInt(v.assetType), contractAddress: v.contractAddress, value: BigInt(v.value), beneficiary, extra: "0x" as const,
  });
  const trade = {
    signer: order.account, signature, sent: [asset(sent[0], t.account)], received: [asset(received[0], order.account)],
    checks: { ...c, salt: c.salt as Hex, uses: BigInt(c.uses), expiration: BigInt(c.expiration), effective: BigInt(c.effective),
      contractSignatureIndex: BigInt(c.contractSignatureIndex), signerSignatureIndex: BigInt(c.signerSignatureIndex), allowedProof: [] },
  };
  const data = encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[trade]] });
  const validate = async (input: Hex) => {
    check(input === data && await exactCall(t, action, input) === input);
  };
  await validate(data);
  return { data, typed: envelope(t, "market", data, false), account: t.account, target: AMOY.marketplace,
    cap: step.cap, packed: step.packed, check: validate, digest: hashTypedData(draft.typed as never), orderHash: t.orderHash };
}

// For one ERC721 the Polygon marketplace pays the resolver's recipient, or the collector if absent.
export function settlement(collector: Hex, fee: bigint, royalty: bigint, recipient: Hex) {
  const absent = recipient === zeroAddress;
  return { collector, fee, royalty, payee: absent ? collector : recipient,
    share: one * (absent ? fee : royalty) / 1_000_000n };
}
const transfer = toEventSelector("Transfer(address,address,uint256)");
export const traded = toEventSelector("Traded(address,bytes32,bytes32,(address,bytes,(uint256,uint256,uint256,bytes32,uint256,uint256,bytes32,bytes32[],(address,bytes4,bytes,bool)[]),(uint256,address,uint256,address,bytes)[],(uint256,address,uint256,address,bytes)[]))");

function parties(t: Terms) {
  return t.id === "UC-11b" ? [t.account, t.other] : [t.other, t.account];
}

export function movements(logs: Log[], t: Terms, rates: ReturnType<typeof settlement>, proof: Awaited<ReturnType<typeof acceptance>>) {
  const [a, b] = parties(t);
  const events = logs.filter(l => l.topics[0] === traded);
  check(events.length === 1);
  same(events[0].address, AMOY.marketplace);
  same(events[0].topics, [traded, pad(t.other), proof.orderHash, proof.digest]);
  const owed = new Map([[a.toLowerCase(), one - rates.share], [rates.payee.toLowerCase(), rates.share]]);
  let copies = 0, spent = 0n;
  for (const log of logs.filter(l => l.topics[0] === transfer)) {
    if (log.address.toLowerCase() === t.collection.toLowerCase()) {
      same(log.topics, [transfer, pad(a), pad(b), toHex(1, { size: 32 })]);
      check(log.data === "0x" && ++copies === 1);
    } else {
      same(log.address, AMOY.mana);
      check(log.topics.length === 3 && /^0x[0-9a-f]{64}$/i.test(log.data));
      const payee = log.topics[2]!.slice(-40).toLowerCase();
      same(log.topics, [transfer, pad(b), pad(("0x" + payee) as Hex)]);
      const amount = BigInt(log.data);
      check(owed.get("0x" + payee) === amount);
      owed.delete("0x" + payee);
      spent += amount;
    }
  }
  check(copies === 1 && spent === one && !owed.size);
}

export type BoundOrder = { key: Hex; tradeId: Hex };

export async function tradeState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sold: boolean, bound?: BoundOrder) {
  const [a, b] = parties(t);
  const market = AMOY.marketplace;
  const call = async (to: Hex, declaration: string, ...args: Hex[]) => {
    const data = toFunctionSelector(declaration) + args.map(v => pad(v).slice(2)).join("");
    const result = await read("eth_call", [{ to, data }, "latest"]);
    check(typeof result === "string" && /^0x[0-9a-f]{64}$/i.test(result));
    return BigInt(result);
  };
  for (const who of [a, b]) {
    check(await call(market, "signerSignatureIndex(address)", who) === 0n);
    check(await call(market, "getNonce(address)", who) === BigInt(sold && who === t.other));
  }
  const marketIndex = Number(await call(market, "contractSignatureIndex()"));
  check(Number.isSafeInteger(marketIndex));
  check(await call(t.collection, "ownerOf(uint256)", "0x01") === BigInt(sold ? b : a));
  check(await call(AMOY.mana, "balanceOf(address)", b) === (sold ? 0n : one));
  check(await call(AMOY.mana, "allowance(address,address)", b, market) === maxUint256 - (sold ? one : 0n));
  if (!sold) check(await call(t.collection, "isApprovedForAll(address,address)", a, market) === 1n);
  check(!sold || bound);
  if (bound) {
    check(await call(market, "cancelledSignatures(bytes32)", bound.key) === 0n);
    check(await call(market, "signatureUses(bytes32)", bound.key) === BigInt(sold));
    check(await call(market, "usedTradeIds(bytes32)", bound.tradeId) === BigInt(sold));
  }
  check(await call(market, "manaAddress()") === BigInt(AMOY.mana));
  check(await call(market, "royaltiesManager()") === BigInt(royalties));
  // Setup checks that the treasury is both item zero's beneficiary and the collection creator.
  const recipient = toHex(await call(royalties, "getRoyaltiesReceiver(address,uint256)", t.collection, "0x01"), { size: 20 });
  check(recipient !== zeroAddress && recipient === creator.toLowerCase());
  const collector = toHex(await call(market, "feeCollector()"), { size: 20 });
  const fee = await call(market, "feeRate()"), royalty = await call(market, "royaltiesRate()");
  check(fee + royalty < 1_000_000n && collector !== zeroAddress &&
    new Set([a,b,creator,collector,relay].map(v => v.toLowerCase())).size === 5);
  for (const tag of ["latest", "pending"])
    check(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sold));
  return { marketIndex, rates: settlement(collector, fee, royalty, recipient),
    height: BigInt(String(await read("eth_blockNumber", []))), balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}
