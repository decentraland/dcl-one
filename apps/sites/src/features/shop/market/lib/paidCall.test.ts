// @vitest-environment jsdom
import { askingFor, walletRefused } from "@shop/checkout/chain/wallet-network";
import { reviewAttempt } from "@shop/model/review";
import { expect, it, vi } from "vitest";

import { accountWallet } from "./accountWallet";
import { payingOnly } from "./paidCall";

const A = `0x${"ab".repeat(20)}`;
const call = { chainId: 137, from: A, to: `0x${"cd".repeat(20)}`, data: "0x12" as const };

it.each([
  ["goes to the wallet", true],
  ["never reaches it once the sign-in changed, though its account and its confirmation are the same", false],
])("what is paid for, while the Shop's own wallet reads its account, %s", async (_what, stays) => {
  let same = true;
  let answer: (() => void) | null = null;
  const sent = vi.fn(async () => `0x${"1".repeat(64)}`);
  const wallet = {
    request: vi.fn(({ method }: { method: string }): Promise<unknown> => {
      if (method === "eth_sendTransaction") return sent();
      if (method === "eth_chainId") return Promise.resolve("0x89");
      return answer ? Promise.resolve([A]) : new Promise((done) => (answer = () => done([A])));
    }),
  };
  const paying = payingOnly(accountWallet(wallet as never, A), call, () => same);
  const asked = paying.request(askingFor({ method: "eth_sendTransaction", params: [{ from: A, to: call.to, data: call.data }] }, { chainId: 137, review: reviewAttempt() } as never)).catch((e: unknown) => e);
  await vi.waitFor(() => expect(answer).not.toBeNull());
  same = stays;
  answer!();
  const end = await asked;
  expect(sent).toHaveBeenCalledTimes(stays ? 1 : 0);
  if (!stays) expect(walletRefused(end)).toBe(true);
});
