// Which wallet signs an email account's Ethereum step or offer: the one `ethereumWalletNow` names when the signature
// starts (thirdweb when this browser holds the account's thirdweb session, otherwise its Magic sign-in), and only that
// one. A wallet that refuses, fails or takes too long ends the step: the other is never tried. The wallet must still be
// the same one on the same sign-in right before it is asked and once it answered, or its answer is dropped. Right before
// it is asked, the attempt's own guard (its deadline, its review) is asked too, by the wallet itself. A wallet that fails
// is never retried and never handed to the other wallet: once the attempt ended meanwhile (its review closed, its deadline
// passed) it is reported as the attempt's own refusal, and after the sign-in changed as the sign-in having ended.
import type { Hex } from "viem";

import { ReviewEndedError } from "@shop/model/review";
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

/** A guard that remembers what it threw, so that a refusal of the attempt's own is told from the wallet's failure. */
function remembering(guard: () => void) {
  let refusal: { error: unknown } | null = null;
  return {
    ask() {
      try {
        guard();
      } catch (e) {
        refusal = { error: e };
        throw e;
      }
    },
    threw: (e: unknown) => refusal !== null && refusal.error === e,
  };
}

const GO = () => {};

/**
 * What a wallet's rejection is reported as. The attempt's own refusal stays what it is: what its guard threw (its deadline,
 * its review), or throws when asked again once the wallet failed (an attempt that ended while the wallet signed). So do a
 * sign-in and a review the wallet saw end. Anything else is the wallet's failure, its own timeouts included, unless the
 * wallet picked is no longer the account's by then: that is evidence the sign-in ended, and it says so.
 */
function rejection(e: unknown, own: (e: unknown) => boolean, moved: () => boolean, guard: () => void = GO): unknown {
  if (e instanceof SignInEndedError || e instanceof ReviewEndedError || own(e)) return e;
  try {
    guard();
  } catch (stopped) {
    return stopped;
  }
  return moved() ? ended() : e;
}

const NONE = () => false;

/** A signer factory that picks the account's wallet once per signer and holds to it. */
export function createWalletSigner(deps: WalletSignerDeps): SignerFactory {
  return async (account, chainId) => {
    const chosen = deps.wallet(account);
    // The sender read the capability before it asked for a signer: no wallet now means the sign-in changed since.
    if (!chosen) throw new SignInEndedError("No wallet of this account can sign here.");
    const moved = () => !sameEthereumWallet(deps.wallet(account), chosen);
    const still = () => {
      if (moved()) throw ended();
    };
    let inner: Awaited<ReturnType<SignerFactory>>;
    try {
      inner = chosen.kind === "thirdweb" ? await deps.thirdweb(account, chainId) : await deps.magic(account, chainId, chosen.key);
    } catch (e) {
      throw rejection(e, NONE, moved);
    }
    still();
    return {
      address: inner.address,
      async signTransaction(tx, guard): Promise<Hex> {
        const asked = remembering(() => {
          guard();
          still();
        });
        let raw: Hex;
        try {
          raw = await inner.signTransaction(tx, asked.ask);
        } catch (e) {
          throw rejection(e, asked.threw, moved, guard);
        }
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
    const moved = () => !sameEthereumWallet(deps.wallet(account), chosen);
    const check = () => {
      guard();
      if (moved()) throw ended();
    };
    const asked = remembering(check);
    let signature: string | null;
    try {
      if (chosen.kind === "thirdweb") {
        asked.ask();
        signature = await deps.thirdweb(typedData, account);
      } else {
        signature = await deps.magic(typedData, account, deps.buildChainId(), chosen.key, asked.ask);
      }
    } catch (e) {
      throw rejection(e, asked.threw, moved, guard);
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
