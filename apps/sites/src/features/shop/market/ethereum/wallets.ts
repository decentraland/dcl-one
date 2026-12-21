// Which wallet signs an email account's Ethereum step or offer: the one `ethereumWalletNow` names when the signature
// starts (thirdweb when this browser holds the account's thirdweb session, otherwise its Magic sign-in), and only that
// one. A wallet that refuses, fails or takes too long ends the step: the other is never tried. The wallet must still be
// the same one on the same sign-in right before it is asked and once it answered, or its answer is dropped.
import type { Hex } from "viem";

import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { sameEthereumWallet, type EthereumWallet } from "./capability";
import { forgetMagicExcept } from "./magic";
import { forgetWalletsExcept as forgetThirdwebExcept, InAppSignerUnavailableError, type SignerFactory } from "./thirdweb";

export type WalletSignerDeps = {
  /** The wallet for `account` now (`ethereumWalletNow`). */
  wallet: (account: string) => EthereumWallet | null;
  thirdweb: SignerFactory;
  /** Magic's signer; `still` is asked right before Magic is. */
  magic: (account: string, chainId: EthereumChainId, key: string, still: () => void) => ReturnType<SignerFactory>;
};

const ended = () => new InAppSignerUnavailableError("The account's sign-in changed.");

/** A signer factory that picks the account's wallet once per signer and holds to it. */
export function createWalletSigner(deps: WalletSignerDeps): SignerFactory {
  return async (account, chainId) => {
    const chosen = deps.wallet(account);
    if (!chosen) throw new InAppSignerUnavailableError("No wallet of this account can sign here.");
    const still = () => {
      if (!sameEthereumWallet(deps.wallet(account), chosen)) throw ended();
    };
    const inner = chosen.kind === "thirdweb" ? await deps.thirdweb(account, chainId) : await deps.magic(account, chainId, chosen.key, still);
    still();
    return {
      address: inner.address,
      async signTransaction(tx): Promise<Hex> {
        still();
        const raw = await inner.signTransaction(tx);
        still();
        return raw;
      },
    };
  };
}

export type OfferSignDeps = {
  wallet: (account: string) => EthereumWallet | null;
  buildChainId: () => EthereumChainId;
  /** thirdweb's typed-data signature, or null without its session for the account. */
  thirdweb: (typedData: unknown, account: string) => Promise<string> | null;
  /** Magic's typed-data signature; `still` is asked right before Magic is. */
  magic: (typedData: unknown, account: string, chainId: EthereumChainId, key: string, still: () => void) => Promise<string>;
};

/** Signs an offer with the account's wallet, picked and held to as a step's is; null when no wallet of it can sign here. */
export function createOfferSign(deps: OfferSignDeps) {
  return async (typedData: unknown, account: string): Promise<string | null> => {
    const chosen = deps.wallet(account);
    if (!chosen) return null;
    const still = () => {
      if (!sameEthereumWallet(deps.wallet(account), chosen)) throw ended();
    };
    const signature = chosen.kind === "thirdweb" ? await deps.thirdweb(typedData, account) : await deps.magic(typedData, account, deps.buildChainId(), chosen.key, still);
    still();
    return signature;
  };
}

/** Forgets the wallets of every account but `account`, thirdweb's and Magic's. Loads nothing. */
export function forgetWalletsExcept(account: string | null): void {
  forgetThirdwebExcept(account);
  forgetMagicExcept(account);
}
