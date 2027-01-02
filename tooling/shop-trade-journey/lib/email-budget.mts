import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseEther, parseGwei } from "viem";
import { gweiLimit } from "./fees.mts";
import type { ChainClient } from "./funding.mts";
import type { Scenario } from "./scenarios.mts";
import { SEPOLIA } from "./places.mts";

const ceiling = 4_000_000_000n;
/** UC-30c takes two paid runs, a day apart, and each has its own attempt. */
export const RENT = "UC-30c-rent", CLAIM = "UC-30c-claim";
export const paidId = (s: Pick<Scenario, "id" | "paidAs">) => s.paidAs ?? s.id;
const approveGas = 165_000n;
// A permission over a collection uses about 136,000, and the account asks for some 30% more.
const allowGas = 200_000n;
const cancelGas = 200_000n;
// A LAND transfer uses up to 316,000, and the account asks for some 30% more.
const transferGas = 450_000n;
export const cancellation = cancelGas * ceiling;

const runLimit = () => parseGwei(String(gweiLimit(SEPOLIA.chain.id)));
const offerLimit = () => (runLimit() < ceiling ? runLimit() : ceiling);

// The Shop quotes twice the next base fee plus the suggested tip, capped at 3 gwei.
async function shopQuote(chain: ChainClient) {
  const [history, tip] = await Promise.all([
    chain.request({ method: "eth_feeHistory", params: ["0x1", "latest", []] }),
    chain.request({ method: "eth_maxPriorityFeePerGas" }),
  ]);
  const fees = history?.baseFeePerGas;
  const next = Array.isArray(fees) && fees.length === 2 ? fees[1] : undefined;
  if (typeof next !== "string" || typeof tip !== "string" || !/^0x[0-9a-f]+$/i.test(next) || !/^0x[0-9a-f]+$/i.test(tip)) throw new Error("email-quote-unavailable");
  const quote = 2n * BigInt(next) + (BigInt(tip) > 3_000_000_000n ? 3_000_000_000n : BigInt(tip));
  if (!quote) throw new Error("email-quote-unavailable");
  return quote;
}

/** Before a paid case takes its only attempt. The gate refuses a fee over the limit, or one at which the permission and
 * the payment, or every cancellation, don't fit in the budget, so a fifth is left for a rise. */
export async function quoteFits(id: string, chain: ChainClient, budget: bigint) {
  const sends = SENDS.get(id);
  const gas = sends ? (sends.length > 1 ? permissionGas(id) : 0n) + (paymentGas(sends.at(-1)![0]!) || transferGas)
    : permissionGas(id) + cancelGas * BigInt(LISTS.get(id)?.length ?? 1);
  const quote = await shopQuote(chain).catch(() => { throw new Error("email-quote-unread"); });
  if (quote > (sends ? runLimit() : offerLimit()) * 8n / 10n || quote * gas > budget * 8n / 10n)
    throw new Error("email-quote-near-limit");
}

/** The listings a case signs, in order. Each one is cancelled before the next, and before the end. */
const LISTS = new Map([["UC-26d", ["1"]], ["UC-26e", ["1", "1.5"]], ["UC-28d", ["1"]], ["UC-28e", ["1"]], [RENT, ["1"]]]);
/** Whether its listings are for rent, at that price a day. */
export const listsRent = (id: string) => id === "UC-28d" || id === "UC-28e" || id === RENT;
export const listingPrices = (id: string): readonly string[] | undefined => LISTS.get(id);
/** The page sets a listing's last day when its form opens, and the guard works it out again at the signature. So a case that
 * lists doesn't start, and isn't claimed, within an hour of the moment at which that day changes. */
export function saleDateHolds(id: string, now = Date.now()) {
  const day = (at: number) => new Date(at + 30 * 86_400_000).toDateString();
  if (LISTS.has(id) && day(now) !== day(now + 3_600_000)) throw new Error("email-sale-date");
}
const permissionGas = (id: string) => LISTS.has(id) || SENDS.get(id)?.[0]?.[0] === "setApprovalForAll" ? allowGas : approveGas;

/** `cancels`: the cancellations that the case may still have to send, which every step leaves paid for. */
export async function offerBudget(chain: ChainClient, left: bigint, step: "approve" | "offer" | "cancel", tx?: { gas: bigint; maxFeePerGas: bigint }, id = "", cancels = 1) {
  const allow = permissionGas(id);
  if (left < BigInt(cancels) * cancellation + (step === "approve" ? allow * ceiling : 0n) ||
      (tx && (tx.maxFeePerGas > offerLimit() || tx.gas > (step === "approve" ? allow : cancelGas))))
    throw new Error("email-offer-budget");
  if (await shopQuote(chain) > offerLimit()) throw new Error("email-offer-fee-limit");
}
const caps = new Map([
  ["UC-43h", 1_600_000_000_000_000n],
  ["UC-27c", 1_600_000_000_000_000n],
  ["UC-26d", 1_600_000_000_000_000n],
  ["UC-26e", 2_400_000_000_000_000n],
  ["UC-28d", 1_600_000_000_000_000n],
  ["UC-28e", 1_600_000_000_000_000n],
  [RENT, 1_600_000_000_000_000n],
  [CLAIM, 2_600_000_000_000_000n],
  ["UC-31c", 2_200_000_000_000_000n],
  ["UC-25j", 2_200_000_000_000_000n],
  ["UC-27d", 3_000_000_000_000_000n],
  ["UC-29f", 3_000_000_000_000_000n],
]);
/** The paid cases in which the account sends and signs nothing else: the calls of each transaction, in order.
 * One before the last may be missing, when its permission is already there. */
const SENDS = new Map([
  ["UC-31c", [["transferFrom", "safeTransferFrom"]]],
  ["UC-25j", [["approve"], ["accept"]]],
  ["UC-27d", [["setApprovalForAll"], ["accept"]]],
  ["UC-29f", [["approve"], ["acceptListing"]]],
  [CLAIM, [["claim"]]],
]);
/** Whether `method` can come after the calls already `sent`: each place in the order is used once, and never goes back. */
export function nextCall(id: string, sent: readonly string[], method: string) {
  const places = SENDS.get(id) ?? [];
  let from = 0;
  for (const call of [...sent, method]) {
    const at = places.findIndex((calls, i) => i >= from && calls.includes(call));
    if (at < 0) return false;
    from = at + 1;
  }
  return true;
}
/** The most gas that the Shop may ask for in each payment, which its permission has to leave in the budget. An accepted offer
 * uses about 650,000, a rent about 1,085,000 and a claim about 445,000, and an email account's transaction asks for some 30% more than it uses. */
const PAYMENT_GAS = new Map([["accept", 1_000_000n], ["acceptListing", 1_600_000n], ["claim", 650_000n]]);
export const paymentGas = (method: string) => PAYMENT_GAS.get(method) ?? 0n;
/** What has to be left after `method`: the whole payment at the same fee, if that call only gives the permission for it. */
export function leftForPayment(id: string, method: string, maxFeePerGas: bigint) {
  const places = SENDS.get(id) ?? [];
  return places.slice(0, -1).some(calls => calls.includes(method)) ? paymentGas(places.at(-1)![0]!) * maxFeePerGas : 0n;
}
/** What B may do in a paid case that trades with it: sign one listing or offer, and send its permission and that signature's cancellation. */
const SELLS = new Map([...["UC-25j", "UC-27d", "UC-29f"].map(id => [id, { bound: 1, sent: 2 }] as const), [RENT, { bound: 2, sent: 2 }]]);
export const sellsToEmail = (id: string) => SELLS.get(id) ?? { bound: 0, sent: 0 };
/** Whether the other wallet of an email case signs and sends nothing: always, but where the case trades with it with gas. */
export const heldBesideEmail = (id: string, gas: boolean) => !(gas && SELLS.has(id));
export const payableEmail = (id: string) => caps.has(id);

function configured(value: string | undefined, max: bigint) {
  if (!value || !/^0\.\d{1,18}$/.test(value) || !parseEther(value) || parseEther(value) > max)
    throw new Error("email-budget-invalid");
  return parseEther(value);
}

export function emailCase(selected: Scenario[], names: string[]) {
  if (!selected.some(s => s.email)) return;
  const [s] = selected;
  if (!s || selected.length !== 1 || names.length !== 1 || names[0] !== s.id || s.on !== SEPOLIA ||
      !payableEmail(paidId(s)) || s.creator || s.third || s.secondEmail) throw new Error("email-case-not-payable");
  return s;
}

export function emailBudget(selected: Scenario[], names: string[], single?: string, batch?: string) {
  const s = emailCase(selected, names);
  if (!s) return;
  const id = paidId(s);
  const limit = configured(single, caps.get(id)!);
  if (configured(batch, 5_400_000_000_000_000n) < limit || (!SENDS.has(id) && limit < BigInt(LISTS.get(id)?.length ?? 1) * cancellation + permissionGas(id) * ceiling))
    throw new Error("email-budget-insufficient");
  return limit;
}

export const claims = () => join(userInfo().homedir, ".shop-journey-paid");

/** Lock the login before reserving any allowance. Only the run that created the lock may release it. */
export function claimSelection(selected: Scenario[], names: string[], login: string | undefined, single?: string, batch?: string, dir?: string) {
  const limit = emailBudget(selected, names, single, batch);
  if (limit === undefined) return;
  const id = paidId(selected[0]!);
  saleDateHolds(id);
  if (!login?.trim()) throw new Error("the inbox also needs E2E_INBOX_ADDRESS");
  return reserveAttempt(id, login, limit, dir);
}

/** An email login as the files of the paid runs name it. */
export const loginKey = (login: string) => createHash("sha256").update(login.trim().toLowerCase()).digest("hex");

export function reserveAttempt(id: string, login: string, limit: bigint, dir = claims()) {
  if (!(/^UC-\d\d[a-z]$/.test(id) || id === RENT || id === CLAIM) || limit <= 0n) throw new Error("email-case-not-payable");
  const account = loginKey(login);
  const lock = join(dir, account + ".lock");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    closeSync(openSync(lock, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("email-account-locked");
    throw new Error("email-lock-unavailable");
  }
  const release = () => unlinkSync(lock);
  try {
    persistAttempt(id, limit, dir);
    return { limit, [Symbol.dispose]: release };
  } catch (error) {
    release();
    throw error;
  }
}

// Consume the whole allowance once, across processes, worktrees and report folders. Never release it on error.
export function claimCase(id: string, limit: bigint, dir = claims()) {
  if (!payableEmail(id) || limit <= 0n || limit > caps.get(id)!) throw new Error("email-case-not-payable");
  persistAttempt(id, limit, dir);
}
function persistAttempt(id: string, limit: bigint, dir: string) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = openSync(join(dir, id), "wx", 0o600);
    try {
      writeFileSync(file, String(limit));
      fsyncSync(file);
    } finally { closeSync(file); }
    for (const path of [dir, join(dir, "..")]) {
      const folder = openSync(path, "r");
      try { fsyncSync(folder); } finally { closeSync(folder); }
    }
  } catch { throw new Error("email-claim-unavailable"); }
}

type Receipt = { status: string; transactionHash: string; from: string; gasUsed: bigint; effectiveGasPrice: bigint };
export function receiptCost(receipt: Receipt, hash: string, from: string, reserved: bigint) {
  const cost = receipt.gasUsed * receipt.effectiveGasPrice;
  if (receipt.status !== "success" || receipt.transactionHash !== hash || receipt.from.toLowerCase() !== from.toLowerCase() ||
      receipt.gasUsed <= 0n || receipt.effectiveGasPrice < 0n || cost > reserved) throw new Error("email-receipt-invalid");
  return cost;
}
