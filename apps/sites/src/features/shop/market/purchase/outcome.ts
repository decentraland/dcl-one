// What a failed write says of itself: whether anything went out. A wallet or a relay that was asked and whose answer was
// lost says neither, and a write like that is never offered again as if it had failed.

import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { MetaTransactionError } from "../lib/metaTx";
import { GaslessCancelFailedError } from "../lib/trades";
import { declined, isTxPending, isTxReverted } from "../lib/tx";

/** The wallet or the relay was asked and its answer was lost: the write may have gone out. */
export class OutcomeUnknownError extends Error {
  override name = "OutcomeUnknownError";
  constructor() {
    super("It isn't known whether the transaction went out.");
  }
}

export const noFundsForFee = (e: unknown): boolean => /insufficient funds/i.test((e as { message?: string } | null)?.message ?? "");

/**
 * A wallet's answer to a send that says nothing went out: the owner's no, a request or an account it doesn't take (EIP-1193's
 * 4100 and 4200), no funds for the fee. Not a wallet that disconnected meanwhile (4900, 4901), which may have sent it.
 */
function walletRefused(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return declined(e) || code === 4100 || code === 4200 || noFundsForFee(e);
}

/** The relay's word that it broadcast nothing. A refusal without it, or any other answer, may have sent the write. */
export function relayRefused(e: unknown): boolean {
  return e instanceof MetaTransactionError && e.notSent;
}

/**
 * `provider`, watched for a transaction it is asked to send: `outcome` reads what its send threw, as `OutcomeUnknownError`
 * when the wallet was asked and didn't say that nothing went out, or answered and something failed later. `onAnswered`: the wallet signed or sent what it was asked.
 */
export function watchSends(provider: Eip1193Provider, onAnswered?: () => void): { provider: Eip1193Provider; outcome: (e: unknown) => unknown } {
  let asked = false;
  let answered = false;
  return {
    provider: {
      request: async (request) => {
        if (request.method === "eth_sendTransaction") asked = true;
        const answer = await provider.request(request);
        if (request.method === "eth_sendTransaction") answered = true;
        if (request.method === "eth_sendTransaction" || request.method === "eth_signTypedData_v4") onAnswered?.();
        return answer;
      },
    },
    outcome: (e) => (asked && (answered || !walletRefused(e)) ? new OutcomeUnknownError() : e),
  };
}

/**
 * One step of a write, with what its failure says: `OutcomeUnknownError` once the relay or the wallet had it and nothing proves
 * that it sent nothing. A receipt, still pending or reverted, is an answer and goes on as it is. Each step is watched on its
 * own: one that ended well says nothing of the next. A `MetaTransactionError` out of here is the relay's word that it sent
 * nothing. `onAnswered`: the wallet signed or sent what it was asked.
 */
export async function guardStep<T>(provider: Eip1193Provider, run: (step: { provider: Eip1193Provider; onPosted: () => void }) => Promise<T>, onAnswered?: () => void): Promise<T> {
  const watched = watchSends(provider, onAnswered);
  let posted = false;
  try {
    return await run({ provider: watched.provider, onPosted: () => void (posted = true) });
  } catch (thrown) {
    const error = thrown instanceof GaslessCancelFailedError ? thrown.original : thrown;
    if (isTxPending(error) || isTxReverted(error)) throw error;
    if (posted) throw relayRefused(error) ? error : new OutcomeUnknownError();
    throw watched.outcome(error);
  }
}
