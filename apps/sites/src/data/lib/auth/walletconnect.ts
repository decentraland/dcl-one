import { startWalletConnectApproval, startWalletConnectSignIn } from "@web-core/auth/walletconnect";
import { setIdentity } from "./session";
import { recordSignIn } from "./signin-kind";
export { hasWalletConnect } from "@web-core/auth/walletconnect";
export type { WalletConnectSession } from "@web-core/auth/walletconnect";

export async function connectWalletConnect(opts: { signal?: AbortSignal; expirationMs?: number } = {}) {
  const session = await startWalletConnectSignIn(opts);
  return {
    ...session,
    connected: session.connected.then((identity) => {
      if (opts.signal?.aborted) return null;
      if (identity) {
        recordSignIn(identity.signer, "web3");
        setIdentity(identity);
      }
      return identity;
    }),
  };
}

export type WalletConnectAccount = {
  address: string;
  send: (method: string, params: unknown[]) => Promise<unknown>;
  close: () => void;
};

export type WalletConnectPairing = {
  uri: string;
  qrDataUrl: string;
  /**
   * The paired account, or null if the pairing was cancelled; rejects on a wallet refusal, failure or a five-minute timeout (`TimeoutError`).
   */
  account: Promise<WalletConnectAccount | null>;
  cancel: () => void;
};

/**
 * Pairs a phone wallet for one approval on `chainId`, kept until `close`, cancel, abort or timeout; a
 * request sent over it then fails rather than wait for the wallet.
 */
export async function pairWalletConnectForApproval(
  method: string,
  opts: { signal?: AbortSignal; chainId?: number; account?: string } = {},
): Promise<WalletConnectPairing> {
  let deliver!: (account: WalletConnectAccount) => void;
  const delivered = new Promise<WalletConnectAccount>((resolve) => {
    deliver = resolve;
  });
  const session = await startWalletConnectApproval(
    [method],
    (address, send, signal) =>
      new Promise<true>((release) => {
        signal.addEventListener("abort", () => release(true), { once: true });
        deliver({ address, send, close: () => release(true) });
      }),
    opts,
  );
  const account = Promise.race([
    delivered,
    session.connected.then(() => {
      if (session.ended.aborted && (session.ended.reason as Error | undefined)?.name === "TimeoutError") {
        throw session.ended.reason as Error;
      }
      return null;
    }),
  ]);
  return { uri: session.uri, qrDataUrl: session.qrDataUrl, account, cancel: session.cancel };
}
