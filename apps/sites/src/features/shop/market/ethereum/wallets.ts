// Which wallet signs an email account's Ethereum step or offer: the one `ethereumWalletNow` names when the signature
// starts (thirdweb when this browser holds the account's thirdweb session, otherwise its Magic sign-in), and only that
// one. A wallet that refuses, fails or takes too long ends the step: the other is never tried. The wallet must still be
// the same one on the same sign-in right before it is asked and once it answered, or its answer is dropped. Right before
// it is asked, the attempt's own guard (its deadline, its review) is asked too, by the wallet itself.
import type { Hex } from "viem";

import type { EthereumChainId } from "@shop/market/lib/sendIntent";
import { sameEthereumWallet, type EthereumWallet } from "./capability";
import { forgetMagicExcept } from "./magic";
import { forgetWalletsExcept as forgetThirdwebExcept, SignInEndedError, type SignerFactory } from "./thirdweb";

export type WalletSignerDeps = {
  /** The wallet for `account` now (`ethereumWalletNow`). */
  wallet: (account: string) => EthereumWallet | null;
  thirdweb: SignerFactory;
  /** Magic's signer with the key it was picked with. */
  magic: (account: string, chainId: EthereumChainId, key: string) => ReturnType<SignerFactory>;
};

const ended = () => new SignInEndedError("The account's sign-in changed.");

/** A signer factory that picks the account's wallet once per signer and holds to it. */
export function createWalletSigner(deps: WalletSignerDeps): SignerFactory {
  return async (account, chainId) => {
    const chosen = deps.wallet(account);
    // The sender read the capability before it asked for a signer: no wallet now means the sign-in changed since.
    if (!chosen) throw new SignInEndedError("No wallet of this account can sign here.");
    const still = () => {
      if (!sameEthereumWallet(deps.wallet(account), chosen)) throw ended();
    };
    const inner = chosen.kind === "thirdweb" ? await deps.thirdweb(account, chainId) : await deps.magic(account, chainId, chosen.key);
    still();
    return {
      address: inner.address,
      async signTransaction(tx, guard): Promise<Hex> {
        const raw = await inner.signTransaction(tx, () => {
          guard();
          still();
        });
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
  /** Magic's typed-data signature; `guard` is asked right before Magic is. */
  magic: (typedData: unknown, account: string, chainId: EthereumChainId, key: string, guard: () => void) => Promise<string>;
};

/**
 * Signs an offer with the account's wallet, picked and held to as a step's is; null when no wallet of it can sign here.
 * `guard` is the attempt's own check, asked with the wallet's right before the wallet is.
 */
export function createOfferSign(deps: OfferSignDeps) {
  return async (typedData: unknown, account: string, guard: () => void): Promise<string | null> => {
    const chosen = deps.wallet(account);
    if (!chosen) return null;
    const check = () => {
      guard();
      if (!sameEthereumWallet(deps.wallet(account), chosen)) throw ended();
    };
    let signature: string | null;
    if (chosen.kind === "thirdweb") {
      check();
      signature = await deps.thirdweb(typedData, account);
    } else {
      signature = await deps.magic(typedData, account, deps.buildChainId(), chosen.key, check);
    }
    check();
    return signature;
  };
}

/** Forgets the wallets of every account but `account`, thirdweb's and Magic's. Loads nothing. */
export function forgetWalletsExcept(account: string | null): void {
  forgetThirdwebExcept(account);
  forgetMagicExcept(account);
}
