import { type Hex, type Log, encodeFunctionData, hashTypedData, keccak256, maxUint256, pad, toEventSelector, toFunctionSelector, toHex, zeroAddress } from "viem";
import { CALLS } from "./asked.mts";
import { contracts, envelope, exactCall, one, same, target, type Terms } from "./amoy-intent.mts";
import { AMOY } from "./places.mts";
import { isOffer, planFor, signsTrade, tradeCases, type End, type TradeId } from "./stack-plan.mts";
import { royalties, store } from "./stack-store.mts";
import { requireTrade as check, type TradePost, type walletDraft } from "./stack-intent.mts";
import type { Rpc } from "./stack-store.mts";

type Draft = ReturnType<typeof walletDraft>;
const bare = (v: { assetType: string; contractAddress: Hex; value: string }, beneficiary: Hex) => ({
  assetType: BigInt(v.assetType), contractAddress: v.contractAddress, value: BigInt(v.value), beneficiary, extra: "0x" as const,
});

/** One relayed call on the signed trade: the other person's `accept`, or its own signer's `cancelSignature`. */
async function tradeCall(order: Terms, draft: Draft, auth: TradePost, step: ReturnType<typeof planFor>[number]) {
  const { signature } = auth, { action } = step;
  const cancel = action === "remove" || action === "withdraw";
  check((cancel || action === "accept" || action === "resale") && step.packed);
  const t = { ...order, ...(!cancel && { account: order.other, other: order.account }), orderHash: keccak256(signature) };
  draft.check(draft.typed);
  draft.checkPost(signature, auth);
  const { checks: c, sent, received } = draft.typed.message;
  const trade = {
    signer: order.account, signature, sent: [bare(sent[0], t.account)], received: [bare(received[0], order.account)],
    checks: { ...c, salt: c.salt as Hex, uses: BigInt(c.uses), expiration: BigInt(c.expiration), effective: BigInt(c.effective),
      contractSignatureIndex: BigInt(c.contractSignatureIndex), signerSignatureIndex: BigInt(c.signerSignatureIndex), allowedProof: [] },
  };
  const data = encodeFunctionData({ abi: CALLS, functionName: cancel ? "cancelSignature" : "accept", args: [[trade]] });
  const validate = async (input: Hex) => {
    check(input === data && await exactCall(t, action, input) === input);
  };
  await validate(data);
  return { data, typed: envelope(t, "market", data, false), asked: envelope(t, "market", data, true), account: t.account, target: AMOY.marketplace,
    cap: step.cap, packed: step.packed, check: validate, digest: hashTypedData(draft.typed as never), orderHash: t.orderHash };
}

export async function acceptance(order: Terms, draft: Draft, auth: TradePost) {
  check(tradeCases[order.id as TradeId]?.end === "sold");
  return tradeCall(order, draft, auth, planFor(order.id)[1]);
}

export async function cancellation(order: Terms, draft: Draft, auth: TradePost) {
  const step = planFor(order.id)[1];
  check(step.action === "remove" || step.action === "withdraw");
  return tradeCall(order, draft, auth, step);
}

/** The permission that the page asks for before the signature: the seller's for its items, or the buyer's for exactly 1 MANA. */
export function permission(order: Terms) {
  const [step] = planFor(order.id);
  check((step.action === "permit-items" || step.action === "permit-mana") && !step.packed);
  const asset = step.action === "permit-items" ? "collection" as const : "mana" as const;
  const data = asset === "collection"
    ? encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [AMOY.marketplace, true] })
    : encodeFunctionData({ abi: CALLS, functionName: "approve", args: [AMOY.marketplace, one] });
  return { data, typed: envelope(order, asset, data, false), asked: envelope(order, asset, data, true), account: order.account, target: contracts(order)[asset],
    cap: step.cap, packed: step.packed, check: async (input: Hex) => { check(input === data); } };
}

/** The call of a case that stores no trade: the transfer of the one token, or the purchase of each item of the cart. */
export async function direct(order: Terms) {
  const plan = planFor(order.id), [step] = plan, { action } = step;
  check(plan.length === 1 && !step.packed && (action === "transfer" || action === "buy"));
  const asset = target(action), data = await exactCall(order, action, "0x");
  return { data, typed: envelope(order, asset, data, false), asked: envelope(order, asset, data, true), account: order.account, target: contracts(order)[asset],
    cap: step.cap, packed: step.packed, check: async (input: Hex) => { check(input === data); } };
}

/** The permissions that Settings turns off, in the order of the page: what each call names, and its nonce on that contract. */
const revoked = { "revoke-store": ["mana", store, 0], "revoke-market": ["mana", AMOY.marketplace, 1], "revoke-items": ["collection", AMOY.marketplace, 0] } as const;
export function revocation(order: Terms, step: ReturnType<typeof planFor>[number]) {
  check(planFor(order.id).some(part => part === step) && !step.packed && Object.hasOwn(revoked, step.action));
  const [asset, operator, nonce] = revoked[step.action as keyof typeof revoked];
  const t = { ...order, nonces: { ...order.nonces, [asset]: nonce } };
  const data = asset === "collection"
    ? encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [operator, false] })
    : encodeFunctionData({ abi: CALLS, functionName: "approve", args: [operator, 0n] });
  return { data, typed: envelope(t, asset, data, false), asked: envelope(t, asset, data, true), account: t.account, target: contracts(t)[asset],
    cap: step.cap, packed: step.packed, check: async (input: Hex) => { check(input === data); } };
}
export type Call = Awaited<ReturnType<typeof import("./stack-credits.mts").creditCall>> | ReturnType<typeof permission> | Awaited<ReturnType<typeof tradeCall>>;

export function settlement(collector: Hex, fee: bigint, royalty: bigint, recipient: Hex) {
  return { collector, fee, royalty, payee: recipient, share: one * royalty / 1_000_000n };
}
const transfer = toEventSelector("Transfer(address,address,uint256)");
export const traded = toEventSelector("Traded(address,bytes32,bytes32,(address,bytes,(uint256,uint256,uint256,bytes32,uint256,uint256,bytes32,bytes32[],(address,bytes4,bytes,bool)[]),(uint256,address,uint256,address,bytes)[],(uint256,address,uint256,address,bytes)[]))");

// The token's holder, and who has the MANA.
function parties(t: Terms) {
  return isOffer(t.id as TradeId) ? [t.other, t.account] : [t.account, t.other];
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

const approvedItems = toEventSelector("ApprovalForAll(address,address,bool)");
const approvedMana = toEventSelector("Approval(address,address,uint256)");
const cancelled = toEventSelector("SignatureCancelled(address,bytes32)");

/** The one copy that a transfer moves. Nothing else moves, no MANA included. */
export function handed(logs: Log[], t: Terms) {
  const moved = logs.filter(l => l.topics[0] === transfer);
  check(moved.length === 1 && moved[0].data === "0x");
  same(moved[0].address, t.collection);
  same(moved[0].topics, [transfer, pad(t.account), pad(t.other), toHex(BigInt(t.token), { size: 32 })]);
}

/** The Store numbers the copies of each item from 1, under the item's own id. */
export const firstCopy = (id: string) => toHex((BigInt(id) << 216n) | 1n, { size: 32 });

/** What one purchase moves, in the Store's order: each item's share and its new copy, then the whole fee. `payer` is who has the MANA. */
export function bought(logs: Log[], t: Terms, { collector, payee, fee }: Pick<ReturnType<typeof settlement>, "collector" | "payee" | "fee">, payer = t.account) {
  const share = one * fee / 1_000_000n;
  const paid = (to: Hex, amount: bigint) => ({ address: AMOY.mana, topics: [transfer, pad(payer), pad(to)], data: toHex(amount, { size: 32 }) });
  const moved = logs.filter(l => l.topics[0] === transfer).map(({ address, topics, data }) => ({ address, topics, data }));
  same(moved, [
    ...t.items.flatMap(id => [paid(payee, one - share),
      { address: t.collection, topics: [transfer, pad(zeroAddress), pad(t.account), firstCopy(id)], data: "0x" }]),
    ...(share ? [paid(collector, share * BigInt(t.items.length))] : []),
  ]);
}

/** A permission or a cancellation moves nothing, and writes its one event on the contract it was sent to. */
export function effect(logs: Log[], t: Terms, action: string, call: Call) {
  check(logs.every(l => l.address.toLowerCase() === call.target.toLowerCase()) && !logs.some(l => l.topics[0] === transfer));
  const events = logs.filter(l => [approvedItems, approvedMana, cancelled, traded].includes(l.topics[0]!));
  check(events.length === 1);
  const [{ topics, data }] = events;
  if (action === "remove" || action === "withdraw") {
    // MarketplaceV5 names the trade's digest here, and the signature's hash only in Traded.
    check("digest" in call);
    same(topics, [cancelled, pad(t.account), call.digest]);
    return check(data === "0x");
  }
  if (Object.hasOwn(revoked, action)) {
    const [asset, operator] = revoked[action as keyof typeof revoked];
    same(topics, [asset === "collection" ? approvedItems : approvedMana, pad(t.account), pad(operator)]);
    return check(data === toHex(0, { size: 32 }));
  }
  same(topics, [action === "permit-items" ? approvedItems : approvedMana, pad(t.account), pad(AMOY.marketplace)]);
  check(BigInt(data) === (action === "permit-items" ? 1n : one));
}

export type BoundOrder = { key: Hex; tradeId: Hex };
export type Kept = { bound: BoundOrder; status: Exclude<End, "given" | "bought" | "revoked" | "credited"> };

export function reader(read: Rpc) {
  return async (to: Hex, declaration: string, ...args: Hex[]) => {
    const data = toFunctionSelector(declaration) + args.map(v => pad(v).slice(2)).join("");
    const result = await read("eth_call", [{ to, data }, "latest"]);
    check(typeof result === "string" && /^0x[0-9a-f]{64}$/i.test(result));
    return BigInt(result);
  };
}

/** The whole state of a cart at one block: what its buyer has, and what the Store takes of each sale. */
async function cartState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sent: number) {
  const { mana, store } = contracts(t), call = reader(read);
  const before = String(await read("eth_blockNumber", []));
  const total = one * BigInt(t.items.length), a = t.account;
  check(await call(store, "getNonce(address)", a) === BigInt(sent));
  check(await call(mana, "balanceOf(address)", a) === (sent ? 0n : total));
  check(await call(mana, "allowance(address,address)", a, store) === maxUint256 - (sent ? total : 0n));
  check(await call(t.collection, "balanceOf(address)", a) === BigInt(sent ? t.items.length : 0));
  if (sent) for (const id of t.items) check(await call(t.collection, "ownerOf(uint256)", firstCopy(id)) === BigInt(a));
  check(await call(store, "acceptedToken()") === BigInt(mana));
  const collector = toHex(await call(store, "feeOwner()"), { size: 20 }), fee = await call(store, "fee()");
  check(fee < 1_000_000n && collector !== zeroAddress &&
    new Set([a, t.other, creator, collector, relay].map(v => v.toLowerCase())).size === 5);
  for (const tag of ["latest", "pending"])
    check(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sent));
  const height = String(await read("eth_blockNumber", []));
  check(height === before);
  // Setup checks that the creator is the beneficiary of every item.
  return { marketIndex: t.marketIndex, rates: settlement(collector, fee, 0n, creator), height: BigInt(height),
    balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}

/** The whole state of someone turning their permissions off, at one block. `sent`: how many of the three are off. */
async function permissionState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sent: number) {
  const { mana, store, market } = contracts(t), call = reader(read), a = t.account;
  const before = String(await read("eth_blockNumber", []));
  for (const [i, spender] of [store, market].entries())
    check(await call(mana, "allowance(address,address)", a, spender) === (sent > i ? 0n : maxUint256));
  check(await call(t.collection, "isApprovedForAll(address,address)", a, market) === BigInt(sent < 3));
  check(await call(mana, "getNonce(address)", a) === BigInt(Math.min(sent, 2)) && await call(t.collection, "getNonce(address)", a) === BigInt(sent > 2));
  for (const to of [store, market]) check(await call(to, "getNonce(address)", a) === 0n);
  check(await call(t.collection, "ownerOf(uint256)", "0x01") === BigInt(a) && await call(t.collection, "balanceOf(address)", a) === 1n);
  check(await call(mana, "balanceOf(address)", a) === 0n && await call(mana, "balanceOf(address)", t.other) === one);
  for (const tag of ["latest", "pending"])
    check(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sent));
  const height = String(await read("eth_blockNumber", []));
  check(height === before);
  // No sale, so no rate applies.
  return { marketIndex: t.marketIndex, rates: settlement(zeroAddress, 0n, 0n, creator), height: BigInt(height),
    balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}

/** The whole state at one block. `sent`: how many of the case's relayed calls ran. `kept`: what the contract says of each signed trade. */
export async function tradeState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sent: number, kept: Kept[] = []) {
  const [a, b] = parties(t);
  const { permitted, end } = tradeCases[t.id as TradeId];
  const step = planFor(t.id).find(part => !signsTrade(part.action))!;
  const caller = step.action === "accept" || step.action === "resale" ? t.other : t.account;
  const sold = sent && end === "sold", given = sent && end === "given";
  check(Number.isSafeInteger(sent) && sent >= 0 && sent <= planFor(t.id).filter(part => !signsTrade(part.action)).length);
  // A payment with Credits has its own state, in stack-credits.mts.
  check(end !== "credited");
  if (end === "revoked") return permissionState(read, t, relay, creator, sent);
  if (end === "bought") return cartState(read, t, relay, creator, sent);
  const before = String(await read("eth_blockNumber", []));
  const market = AMOY.marketplace, call = reader(read);
  for (const who of [a, b]) {
    check(await call(market, "signerSignatureIndex(address)", who) === 0n);
    check(await call(market, "getNonce(address)", who) === BigInt(sent && permitted && who === caller));
  }
  if (step.action === "permit-items" || step.action === "transfer") check(await call(t.collection, "getNonce(address)", a) === BigInt(sent));
  if (step.action === "permit-mana") check(await call(AMOY.mana, "getNonce(address)", b) === BigInt(sent));
  const marketIndex = Number(await call(market, "contractSignatureIndex()"));
  check(Number.isSafeInteger(marketIndex));
  check(await call(t.collection, "ownerOf(uint256)", "0x01") === BigInt(sold || given ? b : a));
  check(await call(AMOY.mana, "balanceOf(address)", b) === (sold ? 0n : one));
  check(await call(AMOY.mana, "allowance(address,address)", b, market) ===
    (permitted ? maxUint256 - (sold ? one : 0n) : sent && step.action === "permit-mana" ? one : 0n));
  if (!sold) check(await call(t.collection, "isApprovedForAll(address,address)", a, market) ===
    BigInt(permitted || (sent && step.action === "permit-items")));
  check(!sold || kept.length);
  // Cancelled, sold and open differ here, read under the signer and the digest. The signature's own hash is never a key.
  for (const { bound, status } of kept) {
    check(await call(market, "cancelledSignatures(bytes32)", bound.key) === BigInt(status === "cancelled"));
    check(await call(market, "signatureUses(bytes32)", bound.key) === BigInt(status === "sold"));
    check(await call(market, "usedTradeIds(bytes32)", bound.tradeId) === BigInt(status === "sold"));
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
    check(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sent));
  const height = String(await read("eth_blockNumber", []));
  check(height === before);
  return { marketIndex, rates: settlement(collector, fee, royalty, recipient), height: BigInt(height), balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}
