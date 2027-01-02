import { encodeAbiParameters, isAddressEqual, keccak256, pad, recoverMessageAddress, toEventSelector, toHex, zeroAddress, zeroHash, type Hex, type Log } from "viem";
import { contracts, envelope, exactCall, one, same, type Terms } from "./amoy-intent.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { issued, type Issued } from "./credits.mts";
import { bought, firstCopy, reader, settlement } from "./stack-accept.mts";
import { requireTrade } from "./stack-intent.mts";
import { mapping, type Rpc } from "./stack-store.mts";
import { hex, pins, type Read } from "./stack-cache.mts";

/** Where the answers go when a check fails. No run loads this file. */
export const refusedCredits = "refused-credits.json";

/** The code of dcl-one's CreditsManager at the pinned block, and nothing else. What else it needs is worked out from this code. */
export const creditsReads = (): Read[] => [{ method: "eth_getCode", params: [AMOY_CREDITS_MANAGER.toLowerCase(), hex(pins.amoy.block)] }];

export function creditsProblem(rows: [Read, unknown][]) {
  const code = rows.find(([r]) => r.method === "eth_getCode")?.[1];
  if (!/^0x[0-9a-f]{2}/i.test(String(code))) return "CreditsManager has no code";
}

const mana = "0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0";
const any = () => true, zero = (v: bigint) => v === 0n;
/**
 * Everything else that one payment and the node's checks read at the pinned block: what, where, what its value must be, and what
 * the tool says when it isn't. The slots come from the compiler's layout of the deployed source.
 */
const creditValues: [method: "eth_getBalance" | "eth_getTransactionCount" | "eth_getStorageAt", contract: string, slot: string, ok: (v: bigint) => boolean, problem: string][] = [
  ["eth_getBalance", AMOY_CREDITS_MANAGER, "", any, ""],
  ["eth_getTransactionCount", AMOY_CREDITS_MANAGER, "", any, ""],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x1", zero, "CreditsManager is paused"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x2", v => v === 1n, "CreditsManager is locked"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x9", v => v >= 2n * one, "its hourly limit is under 2 MANA"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0xa", any, ""],
  // Checked below, against the block's hour.
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0xb", any, ""],
  // Two switches in one slot: new items on, resales off.
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0xc", v => v === 1n, "its sales switches are not new items only"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0xad2542b52072559863dcfcfd3d04c7f9c27b74598e3da125624e54a9eb871aa", zero, "it has the Store as a marketplace"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x5c19454b44b4df0b8b565696e7bc2c96f9fbb886957b8f894cbcf2354dde490f", zero, "it allows executor 1"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x6c951072980beb250efda65b7613c760c49581fe6961776af0a4bf2d9bf12638", zero, "it allows executor 2"],
  ["eth_getStorageAt", AMOY_CREDITS_MANAGER, "0x5e98eefe832b6359c94d8da5ab8ba534f65978761e34b6167f04f0ad43cbb5b8", zero, "it allows executor 3"],
  ["eth_getStorageAt", mana, "0xf5fea78853e2d309fc38f20d53b1f4fee28634d642a673c3bf77beb7816f694a", v => v >= 2n * one, "it has under 2 MANA"],
  ["eth_getStorageAt", mana, "0x4bb366f04576df20f62f14c6ee24fc33ef1fb2eacf45957e90183d646c5b2b9e", any, ""],
];

export const creditSlotReads = (): Read[] => creditValues.map(([method, contract, slot]) =>
  ({ method, params: [contract.toLowerCase(), ...(slot ? [slot] : []), hex(pins.amoy.block)] }));

/** The first value that isn't what the payment needs. `rows`: the chain, the block and the list, in that order. */
export function creditSlotsProblem(rows: [Read, unknown][]) {
  const values = rows.slice(2).map(([, v]) => BigInt(String(v)));
  if (values.length !== creditValues.length) return "the list is incomplete";
  for (const [i, [, , , ok, problem]] of creditValues.entries()) if (!ok(values[i]!)) return problem;
  const hour = BigInt((rows[1]![1] as { timestamp: string }).timestamp) / 3600n;
  const [limit, credited, last] = [values[4]!, values[5]!, values[6]!];
  if (last > hour) return "its last hour is after the block";
  // What it credited counts only within that same hour.
  if (last === hour && limit - credited < 2n * one) return "under 2 MANA is left of its hourly limit";
}

/** What A pays for each item: 1 MANA is 25 cents at the local rate, and the node rounds each item up to whole Credits of 10 cents.
 * So two items cost 6 Credits, where 2 MANA at once would be 5. The 2% below is not in it. */
const centsEach = 30;
/** What the local mock card gives A, once. Both cases cost less, and leave it some. */
export const creditTopup = "10";
/** The three writes of a payment with Credits, beside the relay's. */
export const creditPaths = { card: "/credits/topup/mock-card", batch: "/shop-api/v1/credit-authorizations/batch", submitted: "/shop-api/v1/credit-authorizations/submitted" } as const;
/** The node signs 2% over the price (`DEFAULT_ORACLE_BUFFER_BPS`). The contract takes only the price. */
const signedEach = one * 102n / 100n;
/** How long a credit lasts (`DEFAULT_TTL_SECONDS`). */
const lasts = 300;

const creditFields = [{ type: "address" }, { type: "uint256" }, { type: "address" }, { type: "tuple", components: [
  { name: "value", type: "uint256" }, { name: "expiresAt", type: "uint256" }, { name: "salt", type: "bytes32" }] }] as const;

/** The credit's hash in the contract, which names who may use it, the chain and the manager. */
export const creditHash = (account: Hex, { value, expires, salt }: Pick<Issued, "value" | "expires" | "salt">) =>
  keccak256(encodeAbiParameters(creditFields, [account, 80002n, AMOY_CREDITS_MANAGER, { value, expiresAt: expires, salt: salt as Hex }]));

/** The one credit of a run. It takes the node's answer once, only if it is exactly the one that the case needs, and gives it once. */
export function oneCredit({ account, signer, items }: { account: Hex; signer: Hex; items: string[] }) {
  let phase: "empty" | "issued" | "used" | "closed" = "empty", kept: Issued | undefined;
  function move(from: typeof phase) {
    const current = phase;
    phase = "closed";
    requireTrade(current === from);
  }
  return {
    async issue(asked: unknown, answer: unknown) {
      move("empty");
      const count = BigInt(items.length), now = Math.floor(Date.now() / 1000);
      requireTrade(count === 1n || count === 2n);
      const credit = issued(asked, answer);
      const { credit: { id, signature }, oracleRate, lines } = answer as { credit: { id: string; signature: Hex }; oracleRate: string; lines?: unknown };
      const amount = String(signedEach * count);
      requireTrade(/^0x[0-9a-f]{64}$/.test(id) && id !== zeroHash && /^0x[0-9a-f]{130}$/.test(signature));
      requireTrade(credit.expires > BigInt(now) && credit.expires <= BigInt(now + lasts));
      same(credit.items, items);
      same(answer, {
        credit: { id, amount, availableAmount: amount, expiresAt: Number(credit.expires), signature, contract: AMOY_CREDITS_MANAGER },
        maxCreditedValue: amount, usdCents: centsEach * items.length, oracleRate, ...(lines !== undefined && { lines: items.map(item => ({
          usdCents: centsEach, tradeId: null, contractAddress: item.split(":")[0], itemId: item.split(":")[1], name: null })) }),
      });
      requireTrade(isAddressEqual(await recoverMessageAddress({ message: { raw: creditHash(account, credit) }, signature }), signer));
      kept = credit;
      phase = "issued";
      return credit;
    },
    use(): Issued {
      move("issued");
      phase = "used";
      return kept!;
    },
  };
}

/** The one relayed `useCredits`, built from the run's credit. The page picks only the inner call's salt and expiry. */
export async function creditCall(order: Terms, asked: unknown, credit: Issued, cap: bigint) {
  const { functionData } = (asked as { message: { functionData: Hex } }).message;
  const data = await exactCall(order, "credits", functionData, credit);
  const wanted = envelope(order, "credits", data, true);
  same(asked, wanted);
  return { data, typed: envelope(order, "credits", data, false), asked: wanted, account: order.account, target: AMOY_CREDITS_MANAGER as Hex,
    cap, packed: true, check: async (input: Hex) => { requireTrade(input === data); } };
}

/** The fixed reasons that the local Shop gives when its pass over spent Credits isn't the one a case needs. The launcher shows only these. */
export const creditStops: ReadonlySet<string> = new Set([
  "stopped: the pass over spent Credits failed", "stopped: the pass over spent Credits was paused",
  "stopped: the pass over spent Credits did not publish", "stopped: the pass found another number of spent Credits",
]);

const used = toEventSelector("CreditUsed(address,bytes32,(uint256,uint256,bytes32),uint256)");
const closed = toEventSelector("CreditsUsed(address,uint256,uint256)");
const words = (...values: bigint[]) => "0x" + values.map(v => toHex(v, { size: 32 }).slice(2)).join("");
/** What the payment moves: the manager pays the Store for each item, A gets the copies, and the credit is spent for exactly the price. */
export function creditMoves(logs: Log[], t: Terms, rates: Parameters<typeof bought>[2], credit: Issued) {
  bought(logs, t, rates, AMOY_CREDITS_MANAGER);
  const spent = one * BigInt(t.items.length);
  const events = logs.filter(l => l.topics[0] === used || l.topics[0] === closed).map(({ address, topics, data }) => ({ address, topics, data }));
  same(events, [
    { address: AMOY_CREDITS_MANAGER, topics: [used, pad(t.account), creditHash(t.account, credit)],
      data: words(credit.value, credit.expires, BigInt(credit.salt), spent) },
    // The MANA that left the manager, and how much of it the credit covered: all of it, so none is A's own.
    { address: AMOY_CREDITS_MANAGER, topics: [closed, pad(t.account)], data: words(spent, spent) },
  ]);
}

/**
 * The whole state of a payment with Credits at one block. `sent`: whether it ran. `funds` is the manager's MANA with the payment
 * added back, so it stays the same from the first read to the last.
 */
export async function creditState(read: Rpc, t: Terms, relay: Hex, creator: Hex, sent: 0 | 1) {
  const { mana, store, credits } = contracts(t), call = reader(read), a = t.account;
  const before = String(await read("eth_blockNumber", []));
  const total = one * BigInt(t.items.length), paid = sent ? total : 0n;
  requireTrade(await call(credits, "getNonce(address)", a) === BigInt(sent) && await call(store, "getNonce(address)", a) === 0n);
  requireTrade(await call(mana, "balanceOf(address)", a) === 0n);
  requireTrade(await call(t.collection, "balanceOf(address)", a) === BigInt(sent ? t.items.length : 0));
  if (sent) for (const id of t.items) requireTrade(await call(t.collection, "ownerOf(uint256)", firstCopy(id)) === BigInt(a));
  const funds = await call(mana, "balanceOf(address)", credits) + paid;
  requireTrade(funds >= total);
  // The payment leaves the Store no permission on the manager's MANA.
  if (sent) requireTrade(await call(mana, "allowance(address,address)", credits, store) === 0n);
  requireTrade(await call(store, "acceptedToken()") === BigInt(mana));
  const collector = toHex(await call(store, "feeOwner()"), { size: 20 }), fee = await call(store, "fee()");
  requireTrade(fee < 1_000_000n && collector !== zeroAddress &&
    new Set([a, t.other, creator, collector, relay, credits].map(v => v.toLowerCase())).size === 6);
  for (const tag of ["latest", "pending"])
    requireTrade(BigInt(String(await read("eth_getTransactionCount", [relay, tag]))) === BigInt(sent));
  const height = String(await read("eth_blockNumber", []));
  requireTrade(height === before);
  return { marketIndex: t.marketIndex, rates: { ...settlement(collector, fee, 0n, creator), funds }, height: BigInt(height),
    balance: BigInt(String(await read("eth_getBalance", [relay, "latest"]))) };
}

const role = keccak256(toHex("CREDITS_SIGNER_ROLE"));
/** Where setup writes, on the fork only, that the run's signer may sign credits. */
export const signerSlot = (signer: Hex) => mapping(signer, mapping(role, 0));

/** The manager's slots about this run's own people and credit. Nobody had written any of them at the pinned block, so none is asked for outside. */
export function creditSlots(account: Hex, signer: Hex) {
  const targets = new Map<Hex, Hex>([
    [mapping(account, 5), AMOY_CREDITS_MANAGER], // nonces
    [mapping(account, 6), AMOY_CREDITS_MANAGER], // denied
    [signerSlot(signer), AMOY_CREDITS_MANAGER],
  ]);
  let bound = false;
  return {
    target: (key: Hex) => targets.get(key),
    /** The credit's own two, once the server has signed it. */
    bind(credit: Issued) {
      requireTrade(!bound);
      bound = true;
      const hash = creditHash(account, credit);
      targets.set(mapping(hash, 7), AMOY_CREDITS_MANAGER); // revoked
      targets.set(mapping(hash, 8), AMOY_CREDITS_MANAGER); // spent
    },
  };
}
