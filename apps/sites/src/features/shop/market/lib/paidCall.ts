// The wallet of someone who chose to pay for the call the relay turned down: it sends that call and no other.
import { askedFor, askingFor, readChainId, refusedBeforeWallet } from "@shop/checkout/chain/wallet-network";
import type { RefusedCall } from "@shop/checkout/lib/relay-refusal";
import { liveWhile, ReviewEndedError } from "@shop/model/review";
import type { Eip1193Provider } from "@web-core/auth/eip1193";

/** What someone reads when the sign-in changed under what they confirmed. */
export const SIGN_IN_CHANGED = "Your sign-in changed before this was sent, so it wasn't. Try again.";
export const NOT_DONE = "This can't be done right now, and nothing was sent. Try again later.";

const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined);

/**
 * `provider`, which sends only `call`: the same network, sender, contract and data as the one turned down. `same`: whether
 * the sign-in and the wallet are still those that chose it, asked before anything it signs or sends. Reads go through.
 */
export function payingOnly(provider: Eip1193Provider, call: RefusedCall, same: () => boolean): Eip1193Provider {
  const refuse = (message: string) => refusedBeforeWallet(new ReviewEndedError(message));
  return {
    request: async (request) => {
      if (request.method === "eth_sendTransaction") {
        const [tx] = (request.params ?? []) as Record<string, unknown>[];
        const exact = lower(tx?.from) === call.from.toLowerCase() && lower(tx?.to) === call.to.toLowerCase() && lower(tx?.data) === call.data.toLowerCase() && !tx?.value;
        if (!exact || (await readChainId(provider)) !== call.chainId) throw refuse(NOT_DONE);
      }
      if (/^eth_send|sign/i.test(request.method) && !same()) throw refuse(SIGN_IN_CHANGED);
      // Whoever asks the wallet for it reads the review last, after reads of its own: the sign-in is read there too.
      const what = askedFor(request);
      return provider.request(what ? askingFor({ ...request }, { ...what, review: liveWhile(what.review, same) }) : request);
    },
  };
}
