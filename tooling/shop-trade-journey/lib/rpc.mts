// What a page asks the chain's RPC around a transaction. A page that reads something again right after the receipt can be
// answered by a node that doesn't have the block yet, and then shows the old value.
import type { Page, Response } from "playwright-core";
import type { Hex } from "viem";
import { duration } from "./report.mts";

/** `at`: when it asked. A receipt counts once there is one; a read is a contract's answer of one number. */
export type Asked = { at: number; receipt: bigint } | { at: number; to: string; data: string; answer: bigint };
export type Read = Extract<Asked, { to: string }>;

async function askedIn(response: Response): Promise<Asked | undefined> {
  const request = response.request();
  if (request.method() !== "POST" || !request.postData()?.includes("eth_")) return undefined;
  const { method, params } = request.postDataJSON() as { method?: string; params?: [{ to?: string; data?: string }] };
  if (method !== "eth_getTransactionReceipt" && method !== "eth_call") return undefined;
  const at = request.timing().startTime;
  const { result } = (await response.json()) as { result?: unknown };
  if (method === "eth_getTransactionReceipt") return result ? { at, receipt: BigInt((result as { blockNumber: Hex }).blockNumber) } : undefined;
  const { to = "", data = "" } = params?.[0] ?? {};
  return typeof result === "string" && result.length === 66 ? { at, to: to.toLowerCase(), data: data.toLowerCase(), answer: BigInt(result) } : undefined;
}

/** What the page asks from now on, until `stop`. */
export function watchRpc(page: Page): { asked: Asked[]; stop(): void } {
  const asked: Asked[] = [];
  const onResponse = (response: Response) => void askedIn(response).then((a) => a && asked.push(a), () => {});
  page.on("response", onResponse);
  return { asked, stop: () => void page.off("response", onResponse) };
}

/** The page's `wanted` reads after a transaction's receipt, the last one it had by `done`, in words: when, and what `told` makes of the answer. */
export function readsAfter(asked: Asked[], done: number, wanted: (read: Read) => boolean, told: (answer: bigint) => string): string[] {
  const inOrder = [...asked].sort((a, b) => a.at - b.at);
  const receipt = inOrder.findLast((a) => "receipt" in a && a.at <= done);
  if (!receipt || !("receipt" in receipt)) return [];
  const reads = inOrder.flatMap((a) => ("to" in a && a.at > receipt.at && wanted(a) ? [a] : []));
  if (!reads.length) return [`No direct read of it was seen after the receipt, of block ${receipt.receipt}`];
  return reads.map((r) => `The page read it ${duration(r.at - receipt.at)} after asking for the receipt, of block ${receipt.receipt}, and was told ${told(r.answer)}`);
}
