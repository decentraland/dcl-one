// Which wallet signs an email account's step or offer: the one named when the signature starts, and only that one.
import { describe, expect, it, vi } from "vitest";

import { ReviewEndedError } from "@shop/model/review";
import type { EthereumWallet } from "./capability";
import { DeadlineError } from "./deadline";
import { testSigner, TEST_CHAIN } from "./testing";
import { SignInEndedError, type SignableTransaction, type SignerFactory } from "./thirdweb";
import { createOfferSign, createWalletSigner } from "./wallets";

const ACCOUNT = `0x${"a1".repeat(20)}`;
const THIRDWEB: EthereumWallet = { kind: "thirdweb", session: "1" };
const MAGIC: EthereumWallet = { kind: "magic", key: "pk_example_magic" };
const tx: SignableTransaction = { chainId: TEST_CHAIN, nonce: 1, to: `0x${"c3".repeat(20)}`, data: "0x", value: 0n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };

const GO = () => {};
const ENDED = () => {
  throw new Error("the attempt ended");
};

/** A wallet that each read takes from `seq`, keeping the last. */
const walletSeq = (...seq: (EthereumWallet | null)[]) => {
  let i = 0;
  return vi.fn(() => seq[Math.min(i++, seq.length - 1)]!);
};

describe("the wallet that signs a step", () => {
  it("should be thirdweb when that is the account's wallet, and Magic is never asked", async () => {
    const signer = testSigner();
    const magic = vi.fn();
    const sign = createWalletSigner({ wallet: () => THIRDWEB, thirdweb: async () => signer, magic });
    await (await sign(ACCOUNT, TEST_CHAIN)).signTransaction(tx, GO);
    expect(signer.signed).toEqual([tx]);
    expect(magic).not.toHaveBeenCalled();
  });

  it("should be Magic with the key it was picked with, and thirdweb is never asked", async () => {
    const signer = testSigner();
    const thirdweb = vi.fn<SignerFactory>();
    const magic = vi.fn(async () => signer);
    const sign = createWalletSigner({ wallet: () => MAGIC, thirdweb, magic });
    await (await sign(ACCOUNT, TEST_CHAIN)).signTransaction(tx, GO);
    expect(magic).toHaveBeenCalledWith(ACCOUNT, TEST_CHAIN, "pk_example_magic");
    expect(thirdweb).not.toHaveBeenCalled();
    expect(signer.signed).toEqual([tx]);
  });

  it("should refuse when no wallet of the account can sign here", async () => {
    const thirdweb = vi.fn<SignerFactory>();
    const magic = vi.fn();
    await expect(createWalletSigner({ wallet: () => null, thirdweb, magic })(ACCOUNT, TEST_CHAIN)).rejects.toThrow();
    expect(thirdweb).not.toHaveBeenCalled();
    expect(magic).not.toHaveBeenCalled();
  });

  it("should never try Magic when thirdweb fails", async () => {
    const magic = vi.fn();
    const sign = createWalletSigner({ wallet: () => THIRDWEB, thirdweb: async () => Promise.reject(new Error("thirdweb is down")), magic });
    await expect(sign(ACCOUNT, TEST_CHAIN)).rejects.toThrow("thirdweb is down");
    expect(magic).not.toHaveBeenCalled();
  });

  it("should never try Magic when thirdweb's signature fails", async () => {
    const magic = vi.fn();
    const failing = { address: ACCOUNT, signTransaction: async () => Promise.reject(new Error("refused")) };
    const sign = createWalletSigner({ wallet: () => THIRDWEB, thirdweb: async () => failing, magic });
    await expect((await sign(ACCOUNT, TEST_CHAIN)).signTransaction(tx, GO)).rejects.toThrow("refused");
    expect(magic).not.toHaveBeenCalled();
  });

  it("should refuse, asking nothing, when the wallet changed before the signature", async () => {
    const signer = testSigner();
    const sign = createWalletSigner({ wallet: walletSeq(THIRDWEB, THIRDWEB, MAGIC), thirdweb: async () => signer, magic: vi.fn() });
    const made = await sign(ACCOUNT, TEST_CHAIN);
    await expect(made.signTransaction(tx, GO)).rejects.toThrow();
    expect(signer.signed).toEqual([]);
  });

  it("should refuse when the sign-in changed while the wallet was made", async () => {
    const signer = testSigner();
    const sign = createWalletSigner({ wallet: walletSeq(THIRDWEB, { kind: "thirdweb", session: "2" }), thirdweb: async () => signer, magic: vi.fn() });
    await expect(sign(ACCOUNT, TEST_CHAIN)).rejects.toThrow();
  });

  it("should drop what the wallet signed when the wallet changed meanwhile", async () => {
    const signer = testSigner();
    const sign = createWalletSigner({ wallet: walletSeq(MAGIC, MAGIC, MAGIC, null), thirdweb: vi.fn<SignerFactory>(), magic: async () => signer });
    const made = await sign(ACCOUNT, TEST_CHAIN);
    await expect(made.signTransaction(tx, GO)).rejects.toThrow();
    expect(signer.signed).toEqual([tx]);
  });

  it("should hand the wallet the attempt's guard, so an attempt that ended asks it nothing", async () => {
    for (const wallet of [THIRDWEB, MAGIC]) {
      const signer = testSigner();
      const sign = createWalletSigner({ wallet: () => wallet, thirdweb: async () => signer, magic: async () => signer });
      await expect((await sign(ACCOUNT, TEST_CHAIN)).signTransaction(tx, ENDED)).rejects.toThrow("the attempt ended");
      expect(signer.signed).toEqual([]);
    }
  });
});

describe("a wallet that fails", () => {
  const typed = { domain: {}, message: {} };
  const OTHER_SIGN_IN: EthereumWallet = { kind: "thirdweb", session: "2" };
  const down = new Error("the wallet is down");
  /** The account's wallet: `wallet` until `change` is called, then another sign-in. */
  const changing = (wallet: EthereumWallet) => {
    let now: EthereumWallet | null = wallet;
    return { read: () => now, change: () => void (now = OTHER_SIGN_IN) };
  };

  it.each([THIRDWEB, MAGIC])("should say the sign-in ended when its signer can't be made after the sign-in changed, and the wallet's failure otherwise (%o)", async (wallet) => {
    for (const changes of [true, false]) {
      const account = changing(wallet);
      const other = vi.fn();
      const failing = async () => {
        if (changes) account.change();
        throw down;
      };
      const sign = createWalletSigner({ wallet: account.read, thirdweb: wallet.kind === "thirdweb" ? failing : other, magic: wallet.kind === "magic" ? failing : other });
      const answer = await sign(ACCOUNT, TEST_CHAIN).catch((e: unknown) => e);
      if (changes) expect(answer).toBeInstanceOf(SignInEndedError);
      else expect(answer).toBe(down);
      expect(other).not.toHaveBeenCalled();
    }
  });

  it.each([THIRDWEB, MAGIC])("should say the sign-in ended when its signature fails after the sign-in changed, and the wallet's failure otherwise (%o)", async (wallet) => {
    for (const changes of [true, false]) {
      const account = changing(wallet);
      const other = vi.fn();
      const failing = { address: ACCOUNT, signTransaction: async () => (changes && account.change(), Promise.reject(down)) };
      const sign = createWalletSigner({ wallet: account.read, thirdweb: wallet.kind === "thirdweb" ? async () => failing : other, magic: wallet.kind === "magic" ? async () => failing : other });
      const answer = await (await sign(ACCOUNT, TEST_CHAIN)).signTransaction(tx, GO).catch((e: unknown) => e);
      if (changes) expect(answer).toBeInstanceOf(SignInEndedError);
      else expect(answer).toBe(down);
      expect(other).not.toHaveBeenCalled();
    }
  });

  it("should keep the attempt's own refusal, an ended review and a deadline what they are, even once the sign-in changed", async () => {
    const own = new Error("the attempt ended");
    for (const [guard, wallet, thrown] of [
      [() => { throw own; }, null, own],
      [GO, new ReviewEndedError(), null],
      [GO, new DeadlineError(), null],
    ] as const) {
      const account = changing(THIRDWEB);
      const failing = {
        address: ACCOUNT,
        signTransaction: async (_tx: SignableTransaction, asked: () => void) => {
          account.change();
          if (!wallet) asked();
          throw wallet;
        },
      };
      const sign = createWalletSigner({ wallet: account.read, thirdweb: async () => failing, magic: vi.fn() });
      // The guard runs first, so the attempt's refusal reaches the wallet before the wallet's own check does.
      const step = await sign(ACCOUNT, TEST_CHAIN);
      await expect(step.signTransaction(tx, guard)).rejects.toBe(thrown ?? wallet);
    }
  });

  it("should say the sign-in ended when an offer's wallet fails after the sign-in changed, and the wallet's failure otherwise", async () => {
    for (const wallet of [THIRDWEB, MAGIC]) {
      for (const changes of [true, false]) {
        const account = changing(wallet);
        const other = vi.fn();
        const failing = async () => {
          if (changes) account.change();
          throw down;
        };
        const sign = createOfferSign({ wallet: account.read, buildChainId: () => TEST_CHAIN, thirdweb: wallet.kind === "thirdweb" ? failing : other, magic: wallet.kind === "magic" ? failing : other });
        const answer = await sign(typed, ACCOUNT, GO).catch((e: unknown) => e);
        if (changes) expect(answer).toBeInstanceOf(SignInEndedError);
        else expect(answer).toBe(down);
        expect(other).not.toHaveBeenCalled();
      }
    }
  });

  it("should keep the attempt's own refusal what it is when Magic passes it on for an offer", async () => {
    const own = new Error("the attempt ended");
    const account = changing(MAGIC);
    const magic = async (_typed: unknown, _account: string, _chain: number, _key: string, check: () => void) => {
      account.change();
      check();
      return "0xmagic";
    };
    const sign = createOfferSign({ wallet: account.read, buildChainId: () => TEST_CHAIN, thirdweb: vi.fn(), magic });
    await expect(
      sign(typed, ACCOUNT, () => {
        throw own;
      }),
    ).rejects.toBe(own);
  });
});

describe("the wallet that signs an offer", () => {
  const typed = { domain: {}, message: {} };

  it("should be none when no wallet of the account can sign here", async () => {
    const thirdweb = vi.fn();
    const magic = vi.fn();
    expect(await createOfferSign({ wallet: () => null, buildChainId: () => TEST_CHAIN, thirdweb, magic })(typed, ACCOUNT, GO)).toBeNull();
    expect(thirdweb).not.toHaveBeenCalled();
    expect(magic).not.toHaveBeenCalled();
  });

  it("should be thirdweb's signature for a thirdweb account", async () => {
    const magic = vi.fn();
    const sign = createOfferSign({ wallet: () => THIRDWEB, buildChainId: () => TEST_CHAIN, thirdweb: async () => "0xthirdweb", magic });
    expect(await sign(typed, ACCOUNT, GO)).toBe("0xthirdweb");
    expect(magic).not.toHaveBeenCalled();
  });

  it("should be Magic's, on this build's chain and with its key, for a Magic account", async () => {
    const thirdweb = vi.fn();
    const magic = vi.fn(async () => "0xmagic");
    const sign = createOfferSign({ wallet: () => MAGIC, buildChainId: () => TEST_CHAIN, thirdweb, magic });
    expect(await sign(typed, ACCOUNT, GO)).toBe("0xmagic");
    expect(magic).toHaveBeenCalledWith(typed, ACCOUNT, TEST_CHAIN, "pk_example_magic", expect.any(Function));
    expect(thirdweb).not.toHaveBeenCalled();
  });

  it("should never try Magic when thirdweb fails", async () => {
    const magic = vi.fn();
    const sign = createOfferSign({ wallet: () => THIRDWEB, buildChainId: () => TEST_CHAIN, thirdweb: async () => Promise.reject(new Error("down")), magic });
    await expect(sign(typed, ACCOUNT, GO)).rejects.toThrow("down");
    expect(magic).not.toHaveBeenCalled();
  });

  it("should ask the thirdweb wallet nothing once the attempt ended", async () => {
    const thirdweb = vi.fn(async () => "0xthirdweb");
    const sign = createOfferSign({ wallet: () => THIRDWEB, buildChainId: () => TEST_CHAIN, thirdweb, magic: vi.fn() });
    await expect(sign(typed, ACCOUNT, ENDED)).rejects.toThrow("the attempt ended");
    expect(thirdweb).not.toHaveBeenCalled();
  });

  it("should hand Magic the attempt's guard with the wallet's own check", async () => {
    const asked = vi.fn();
    const magic = async (_typed: unknown, _account: string, _chain: number, _key: string, check: () => void) => {
      check();
      asked();
      return "0xmagic";
    };
    await expect(createOfferSign({ wallet: () => MAGIC, buildChainId: () => TEST_CHAIN, thirdweb: vi.fn(), magic })(typed, ACCOUNT, ENDED)).rejects.toThrow("the attempt ended");
    await expect(createOfferSign({ wallet: walletSeq(MAGIC, THIRDWEB), buildChainId: () => TEST_CHAIN, thirdweb: vi.fn(), magic })(typed, ACCOUNT, GO)).rejects.toThrow();
    expect(asked).not.toHaveBeenCalled();
  });

  it("should drop the signature when the wallet changed meanwhile", async () => {
    const sign = createOfferSign({ wallet: walletSeq(MAGIC, THIRDWEB), buildChainId: () => TEST_CHAIN, thirdweb: vi.fn(), magic: async () => "0xmagic" });
    await expect(sign(typed, ACCOUNT, GO)).rejects.toThrow();
  });
});
