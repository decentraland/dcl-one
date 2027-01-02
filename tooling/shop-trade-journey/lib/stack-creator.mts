// A creator's first sale of a new item: the permission for its collection, the signed sale and the state around both.
import { decodeAbiParameters, encodeFunctionData, pad, parseAbiParameters, toEventSelector, toFunctionSelector, toHex, zeroAddress, zeroHash, type Hex, type Log } from "viem";
import { envelope, same, type Terms } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { TYPES } from "./staged.mts";
import { reader, settlement, type Call, type Kept } from "./stack-accept.mts";
import { requireTrade as check, type walletDraft } from "./stack-intent.mts";
import { planFor, salePrice, sellsItem } from "./stack-plan.mts";
import { store, type Rpc } from "./stack-store.mts";

/** Every copy that there can be of a common item. Setup issues none. */
export const saleCopies = 100_000;
/** How long the page keeps a sale open when its creator picks no date. */
export const saleSeconds = 182 * 86_400;
/** How far from the press the page's own times can be, in seconds. */
const near = 90;

function seconds(value: unknown) {
  check(typeof value === "string" && /^\d+$/.test(value) && String(Number(value)) === value);
  return Number(value);
}

type Checks = { effective: string; expiration: string; salt: Hex };
/**
 * The one sale that the page can sign: every copy of item 0, at 0.2 USD each. The page chooses only the salt and the two times,
 * and both times follow from `pressed`, when A pressed the button, in milliseconds.
 */
export function sellDraft(t: Terms, { effective, expiration, salt }: Checks, pressed: number | undefined) {
  check(sellsItem(t.id) && !t.signerIndex && !t.otherIndex);
  check(typeof salt === "string" && /^0x[0-9a-f]{64}$/.test(salt) && salt !== zeroHash);
  const from = seconds(effective), until = seconds(expiration), now = Date.now() / 1000;
  check(pressed !== undefined && Number.isFinite(pressed) && pressed / 1000 <= now);
  const at = pressed / 1000;
  check(from <= now && Math.abs(from - at) <= near && Math.abs(until - (at + saleSeconds)) <= near);
  const amount = String(salePrice), { domain } = envelope(t, "market", "0x", false);
  const checks = { uses: String(saleCopies), expiration, effective, salt, contractSignatureIndex: String(t.marketIndex),
    signerSignatureIndex: "0", allowedRoot: zeroHash, externalChecks: [] };
  const typed = { domain, types: TYPES, primaryType: "Trade", message: { checks,
    sent: [{ assetType: "4", contractAddress: t.collection, value: "0", extra: "0x" }],
    received: [{ assetType: "2", contractAddress: AMOY.mana, value: amount, extra: "0x", beneficiary: t.account }] } };
  const post = (signature: Hex) => ({ signer: t.account, signature, chainId: 80002, network: "MATIC", type: "public_item_order",
    checks: { uses: saleCopies, expiration: until * 1000, effective: from * 1000, salt, contractSignatureIndex: t.marketIndex,
      signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
    sent: [{ assetType: 4, contractAddress: t.collection, itemId: "0", extra: "" }],
    received: [{ assetType: 2, contractAddress: AMOY.mana, amount, extra: "", beneficiary: t.account }] });
  return {
    typed: structuredClone(typed), post,
    check(input: unknown) { same(input, typed); },
    checkPost(signature: Hex, input: unknown) {
      const expected = post(signature), times = (input as typeof expected).checks;
      // The page sends milliseconds, and signs the whole seconds of the same moments.
      for (const [ms, signed] of [[times.effective, from], [times.expiration, until]])
        check(Number.isSafeInteger(ms) && Math.floor(ms / 1000) === signed);
      same(input, { ...expected, checks: { ...expected.checks, effective: times.effective, expiration: times.expiration } });
    },
  } as unknown as ReturnType<typeof walletDraft>;
}

/** The permission that the page asks for first: the marketplace, and nobody else, may sell new items of the collection. */
export function opening(order: Terms) {
  const [step] = planFor(order.id);
  check(sellsItem(order.id) && step.action === "open-sales" && !step.packed);
  const data = encodeFunctionData({ abi: CALLS, functionName: "setMinters", args: [[AMOY.marketplace], [true]] });
  return { data, typed: envelope(order, "collection", data, false), asked: envelope(order, "collection", data, true), account: order.account,
    target: order.collection, cap: step.cap, packed: step.packed, check: async (input: Hex) => { check(input === data); } };
}

export const openedSales = toEventSelector("SetGlobalMinter(address,bool)");
const transfer = toEventSelector("Transfer(address,address,uint256)");
/** The permission writes its one event on the collection, for the marketplace, and moves nothing. */
export function opened(logs: Log[], t: Terms, call: Call) {
  check(logs.every(l => l.address.toLowerCase() === call.target.toLowerCase()) && !logs.some(l => l.topics[0] === transfer));
  same(call.target, t.collection);
  const events = logs.filter(l => l.topics[0] === openedSales);
  check(events.length === 1);
  same(events[0].topics, [openedSales, pad(AMOY.marketplace)]);
  check(events[0].data === toHex(1, { size: 32 }));
}

/** The whole state at one block. `sent`: whether the collection's permission is on. `kept`: what the contract says of the signed sale. */
export async function creatorState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sent: number, kept: Kept[] = []) {
  check(sellsItem(t.id) && (sent === 0 || sent === 1) && kept.length <= sent && kept.every(k => k.status === "open"));
  const market = AMOY.marketplace, a = t.account, call = reader(read);
  same(a, creator);
  check(new Set([a, t.other, relay].map(v => v.toLowerCase())).size === 3);
  const before = String(await read("eth_blockNumber", []));
  check(await call(t.collection, "globalMinters(address)", market) === BigInt(sent) && await call(t.collection, "globalMinters(address)", store) === 0n);
  check(await call(t.collection, "getNonce(address)", a) === BigInt(sent));
  for (const who of [a, t.other]) {
    check(await call(market, "signerSignatureIndex(address)", who) === 0n && await call(market, "getNonce(address)", who) === 0n);
    check(await call(AMOY.mana, "balanceOf(address)", who) === 0n && await call(t.collection, "balanceOf(address)", who) === 0n);
  }
  // A sale that is only signed uses no copy.
  const [, stock, sold] = decodeAbiParameters(parseAbiParameters("string,uint256,uint256,uint256,address,string,string"),
    await read("eth_call", [{ to: t.collection, data: toFunctionSelector("items(uint256)") + "0".repeat(64) }, "latest"]) as Hex);
  check(stock === BigInt(saleCopies) && sold === 0n);
  const marketIndex = Number(await call(market, "contractSignatureIndex()"));
  check(Number.isSafeInteger(marketIndex));
  for (const { bound } of kept) {
    check(await call(market, "cancelledSignatures(bytes32)", bound.key) === 0n && await call(market, "signatureUses(bytes32)", bound.key) === 0n);
    check(await call(market, "usedTradeIds(bytes32)", bound.tradeId) === 0n);
  }
  for (const tag of ["latest", "pending"])
    check(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sent));
  const height = String(await read("eth_blockNumber", []));
  check(height === before);
  // Nobody pays in this case, so no rate applies.
  return { marketIndex, rates: settlement(zeroAddress, 0n, 0n, creator), height: BigInt(height),
    balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}
