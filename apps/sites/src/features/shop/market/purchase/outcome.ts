// What a failed write says of itself: whether anything went out. A wallet or a relay that was asked and whose answer was
// lost says neither, and a write like that is never offered again as if it had failed.

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { MetaTransactionError } from "../lib/metaTx";
import { declined } from "../lib/tx";

/** The wallet or the relay was asked and its answer was lost: the write may have gone out. */
export class OutcomeUnknownError extends Error {
  override name = "OutcomeUnknownError";
  constructor() {
    super("It isn't known whether the transaction went out.");
  }
}

export const noFundsForFee = (e: unknown): boolean => /insufficient funds/i.test((e as { message?: string } | null)?.message ?? "");

/** A wallet's answer that says nothing went out: the owner's no, a request it doesn't take (EIP-1193), no funds for the fee. */
function walletRefused(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return declined(e) || (typeof code === "number" && code >= 4000 && code < 5000) || noFundsForFee(e);
}

/** The relay's answer that it didn't take the write, not a gateway's or a lost one. */
export function relayRefused(e: unknown): boolean {
  return e instanceof MetaTransactionError && (!!e.refused || (e.status !== undefined && e.status >= 400 && e.status < 500));
}

/**
 * `provider`, watched for a transaction it is asked to send: `outcome` reads what its send threw, as `OutcomeUnknownError`
 * when the wallet was asked and didn't say that nothing went out. `onAnswered`: the wallet signed or sent what it was asked.
 */
export function watchSends(provider: Eip1193Provider, onAnswered?: () => void): { provider: Eip1193Provider; outcome: (e: unknown) => unknown } {
  let asked = false;
  return {
    provider: {
      request: async (request) => {
        if (request.method === "eth_sendTransaction") asked = true;
        const answer = await provider.request(request);
        if (request.method === "eth_sendTransaction" || request.method === "eth_signTypedData_v4") onAnswered?.();
        return answer;
      },
    },
    outcome: (e) => (asked && !walletRefused(e) ? new OutcomeUnknownError() : e),
  };
}
