import { encodeAbiParameters, isAddressEqual, keccak256, pad, recoverMessageAddress, toEventSelector, toHex, zeroAddress, zeroHash, type Hex, type Log } from "viem";
import { contracts, envelope, exactCall, one, same, type Terms } from "./amoy-intent.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { issued, type Issued } from "./credits.mts";
import { bought, firstCopy, reader } from "./stack-accept.mts";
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

/** What A pays for each item: 1 MANA is 25 cents at the local rate, and the node rounds each line up to whole Credits of 10 cents. */
const centsEach = 30;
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
    // None of it is A's own MANA.
    { address: AMOY_CREDITS_MANAGER, topics: [closed, pad(t.account)], data: words(spent, 0n) },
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
  return { marketIndex: t.marketIndex, rates: { collector, fee, payee: creator, funds }, height: BigInt(height),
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
