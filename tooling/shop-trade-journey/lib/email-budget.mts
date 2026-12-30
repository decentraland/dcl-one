import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { parseEther } from "viem";
import type { ChainClient } from "./funding.mts";
import type { Scenario } from "./scenarios.mts";
import { SEPOLIA } from "./places.mts";

const ceiling = 4_000_000_000n;
const approveGas = 165_000n;
const cancelGas = 200_000n;
export const cancellation = cancelGas * ceiling;

// The Shop quotes twice the next base fee plus the suggested tip, capped at 3 gwei.
export async function offerBudget(chain: ChainClient, left: bigint, step: "approve" | "offer" | "cancel", tx?: { gas: bigint; maxFeePerGas: bigint }) {
  if (left < cancellation + (step === "approve" ? approveGas * ceiling : 0n) ||
      (tx && (tx.maxFeePerGas > ceiling || tx.gas > (step === "approve" ? approveGas : cancelGas))))
    throw new Error("email-offer-budget");
  const [history, tip] = await Promise.all([
    chain.request({ method: "eth_feeHistory", params: ["0x1", "latest", []] }),
    chain.request({ method: "eth_maxPriorityFeePerGas" }),
  ]);
  const fees = history?.baseFeePerGas;
  const next = Array.isArray(fees) && fees.length === 2 ? fees[1] : undefined;
  if (typeof next !== "string" || typeof tip !== "string" || !/^0x[0-9a-f]+$/i.test(next) || !/^0x[0-9a-f]+$/i.test(tip)) throw new Error("email-quote-unavailable");
  const quote = 2n * BigInt(next) + (BigInt(tip) > 3_000_000_000n ? 3_000_000_000n : BigInt(tip));
  if (!quote || quote > ceiling) throw new Error("email-offer-fee-limit");
}
const caps = new Map([
  ["UC-43h", 1_600_000_000_000_000n],
  ["UC-27c", 1_600_000_000_000_000n],
  ["UC-31c", 2_200_000_000_000_000n],
]);
export const payableEmail = (id: string) => caps.has(id);

function configured(value: string | undefined, max: bigint) {
  if (!value || !/^0\.\d{1,18}$/.test(value) || !parseEther(value) || parseEther(value) > max)
    throw new Error("email-budget-invalid");
  return parseEther(value);
}

export function emailBudget(selected: Scenario[], names: string[], single?: string, batch?: string) {
  if (!selected.some(s => s.email)) return;
  const [s] = selected;
  if (!s || selected.length !== 1 || names.length !== 1 || names[0] !== s.id || s.on !== SEPOLIA ||
      !payableEmail(s.id) || s.creator || s.third || s.secondEmail) throw new Error("email-case-not-payable");
  const limit = configured(single, caps.get(s.id)!);
  if (configured(batch, 5_400_000_000_000_000n) < limit || (s.id !== "UC-31c" && limit < cancellation + approveGas * ceiling))
    throw new Error("email-budget-insufficient");
  return limit;
}

export function claimSelection(selected: Scenario[], names: string[], single?: string, batch?: string, dir?: string) {
  const limit = emailBudget(selected, names, single, batch);
  if (limit !== undefined) claimCase(selected[0]!.id, limit, dir);
  return limit;
}

// Consume the whole allowance once, across processes, worktrees and report folders. Never release it on error.
export function claimCase(id: string, limit: bigint, dir = join(userInfo().homedir, ".shop-journey-paid")) {
  if (!payableEmail(id) || limit <= 0n || limit > caps.get(id)!) throw new Error("email-case-not-payable");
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
