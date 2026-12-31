// What a failed write says of itself: whether anything went out. A wallet or a relay that was asked and whose answer was
// lost says neither, and a write like that is never offered again as if it had failed.

import { relayWaitText } from "@shop/checkout/lib/errors";
import { wasRefusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { MetaTransactionError } from "../lib/metaTx";
import { GaslessCancelFailedError } from "../lib/trades";
import { EarlierMayRunError, isTxPending, isTxReverted, OutcomeUnknownError, walletRefused } from "../lib/tx";

export { noFundsForFee, OutcomeUnknownError } from "../lib/tx";

/** The relay's word that it broadcast nothing. A refusal without it, or any other answer, may have sent the write. */
export function relayRefused(e: unknown): boolean {
  return e instanceof EarlierMayRunError || (e instanceof MetaTransactionError && e.notSent);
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
        const sends = request.method === "eth_sendTransaction";
        const askedBefore = asked;
        if (sends) asked = true;
        const answer = await provider.request(request).catch((e: unknown) => {
          // Refused by this page before the wallet got it, whatever its caller then makes of that error.
          if (sends && wasRefusedBeforeWallet(e)) asked = askedBefore;
          throw e;
        });
        if (sends) answered = true;
        if (sends || request.method === "eth_signTypedData_v4") onAnswered?.();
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
    if (posted) throw relayRefused(error) ? error : new OutcomeUnknownError(relayWaitText(error), true);
    throw watched.outcome(error);
  }
}
