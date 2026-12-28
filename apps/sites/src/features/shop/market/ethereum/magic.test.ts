// @vitest-environment jsdom
// An account's Magic sign-in as its signer on Ethereum, against a Magic that answers as the SDK does (`fakeMagic`): what
// it is asked, what of its answer is taken, and when it is no longer asked.
import "../../test-setup";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getAddress, recoverTypedDataAddress, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { clearIdentity } from "@/data/lib/auth/session";
import { WalletError } from "@/data/lib/auth/wallet";
import { DeadlineError } from "./deadline";
import { forgetMagicExcept, MAGIC_RPC, magicSigner, magicSignTypedData, resetMagicForTests, setMagicConnectForTests, signedBytes } from "./magic";
import { signedExactly } from "./sender";
import { fakeMagic, TEST_CHAIN } from "./testing";
import { InAppSignerUnavailableError, SignInEndedError, type SignableTransaction } from "./thirdweb";

const KEY = "pk_example_magic";
const NOTHING = () => {};

const tx = (over: Partial<SignableTransaction> = {}): SignableTransaction => ({
  chainId: TEST_CHAIN,
  nonce: 4,
  to: `0x${"c3".repeat(20)}`,
  data: "0x095ea7b3",
  value: 0n,
  gas: 60_000n,
  maxFeePerGas: 30_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  ...over,
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

describe("the Magic signer on Ethereum", () => {
  let magic: ReturnType<typeof fakeMagic>;
  let connects: { key: string; chainId: number }[];

  beforeEach(() => {
    magic = fakeMagic();
    connects = [];
    setMagicConnectForTests(async (key, chainId) => {
      connects.push({ key, chainId });
      return magic.client;
    });
  });
  afterEach(() => {
    resetMagicForTests();
    setMagicConnectForTests(null);
    vi.useRealTimers();
  });

  it("should make its client on each Ethereum chain through Decentraland's RPC for Magic", () => {
    expect(MAGIC_RPC).toEqual({
      [CHAIN.ETHEREUM]: "https://rpc.decentraland.org/mainnet?project=magic",
      [CHAIN.SEPOLIA]: "https://rpc.decentraland.org/sepolia?project=magic",
    });
  });

  describe("when the account is logged in on the chain", () => {
    it("should ask Magic to sign exactly the transaction built, and give back bytes the sender takes", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      const raw = await signer.signTransaction(tx(), NOTHING);
      expect(connects).toEqual([{ key: KEY, chainId: TEST_CHAIN }]);
      expect(magic.state.requests).toEqual([
        { from: magic.state.address, to: tx().to, data: "0x095ea7b3", value: "0x0", gas: "0xea60", nonce: "0x4", maxFeePerGas: "0x6fc23ac00", maxPriorityFeePerGas: "0x3b9aca00", chainId: "0x1", type: "0x2" },
      ]);
      expect(await signedExactly(raw, tx(), magic.state.address)).toBe(true);
    });

    it("should prove the login, the account and the chain again right before each signature", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      magic.state.asked.length = 0;
      await signer.signTransaction(tx(), NOTHING);
      expect(magic.state.asked).toEqual(["eth_accounts", "eth_chainId", "eth_signTransaction"]);
    });

    it("should take the raw bytes Magic answers alone as well", async () => {
      magic.state.answer = (raw) => raw;
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      expect(await signedExactly(await signer.signTransaction(tx(), NOTHING), tx(), magic.state.address)).toBe(true);
    });

    it("should hand back what Magic signed when it signed something else, for the sender to refuse", async () => {
      magic.state.tamper = (request) => ({ ...request, nonce: "0x5" });
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      expect(await signedExactly(await signer.signTransaction(tx(), NOTHING), tx(), magic.state.address)).toBe(false);
    });

    it("should make one client per account, chain and key, and another for another chain", async () => {
      await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      expect(connects).toHaveLength(1);
      magic.state.chainId = `0x${CHAIN.SEPOLIA.toString(16)}`;
      await magicSigner(magic.state.address, CHAIN.SEPOLIA, KEY);
      expect(connects).toEqual([{ key: KEY, chainId: TEST_CHAIN }, { key: KEY, chainId: CHAIN.SEPOLIA }]);
    });

    it("should refuse a transaction for another chain than its client's, asking Magic nothing", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      await expect(signer.signTransaction(tx({ chainId: CHAIN.SEPOLIA }), NOTHING)).rejects.toThrow();
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });
  });

  describe("when Magic can't sign for the account", () => {
    it("should refuse when no key is set", async () => {
      await expect(magicSigner(magic.state.address, TEST_CHAIN, "")).rejects.toThrow();
      expect(connects).toEqual([]);
    });

    it("should refuse when Magic is logged out, or answers for another account or chain", async () => {
      magic.state.loggedIn = false;
      await expect(magicSigner(magic.state.address, TEST_CHAIN, KEY)).rejects.toThrow();
      magic.state.loggedIn = true;
      magic.state.accounts = [`0x${"d4".repeat(20)}`];
      await expect(magicSigner(magic.state.address, TEST_CHAIN, KEY)).rejects.toThrow();
      magic.state.accounts = [magic.state.address];
      magic.state.chainId = `0x${CHAIN.SEPOLIA.toString(16)}`;
      await expect(magicSigner(magic.state.address, TEST_CHAIN, KEY)).rejects.toThrow();
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should tell a sign-in that ended from a Magic that failed", async () => {
      magic.state.loggedIn = false;
      await expect(magicSigner(magic.state.address, TEST_CHAIN, KEY)).rejects.toBeInstanceOf(SignInEndedError);
      magic.state.loggedIn = true;
      magic.state.accounts = [`0x${"d4".repeat(20)}`];
      await expect(magicSigner(magic.state.address, TEST_CHAIN, KEY)).rejects.toBeInstanceOf(SignInEndedError);
      magic.state.accounts = [magic.state.address];
      // Another chain, or a login Magic couldn't be asked about, says nothing of the sign-in.
      const chainId = magic.state.chainId;
      magic.state.chainId = `0x${CHAIN.SEPOLIA.toString(16)}`;
      const otherChain = await magicSigner(magic.state.address, TEST_CHAIN, KEY).catch((e: unknown) => e);
      expect(otherChain).toBeInstanceOf(InAppSignerUnavailableError);
      expect(otherChain).not.toBeInstanceOf(SignInEndedError);
      magic.state.chainId = chainId;
      magic.client.user.isLoggedIn = async () => Promise.reject(new Error("Magic is unreachable"));
      const unreachable = await magicSigner(magic.state.address, TEST_CHAIN, KEY).catch((e: unknown) => e);
      expect(unreachable).toBeInstanceOf(Error);
      expect(unreachable).not.toBeInstanceOf(SignInEndedError);
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it.each<[string, (state: ReturnType<typeof fakeMagic>) => void]>([
      ["no list of accounts", (m) => void (m.state.accounts = null as unknown as string[])],
      ["an account that is no address", (m) => void (m.state.accounts = ["not-an-address"])],
      [
        "a refused read of the accounts, with the code of an ended sign-in",
        (m) => {
          const request = m.client.rpcProvider.request;
          m.client.rpcProvider.request = async (args) => (args.method === "eth_accounts" ? Promise.reject(new WalletError("refused", 4100)) : request(args));
        },
      ],
    ])("should not take %s for an ended sign-in, and ask for no signature", async (_, answer) => {
      answer(magic);
      const error = await magicSigner(magic.state.address, TEST_CHAIN, KEY).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SignInEndedError);
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it.each<[string, unknown]>([
      ["a string", "yes"],
      ["a number", 1],
      ["an object", {}],
    ])("should refuse a login answer that is %s, not exactly true, as Magic's failure, and ask for no signature", async (_, loggedIn) => {
      (magic.state as { loggedIn: unknown }).loggedIn = loggedIn;
      const refused = await magicSigner(magic.state.address, TEST_CHAIN, KEY).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(InAppSignerUnavailableError);
      expect(refused).not.toBeInstanceOf(SignInEndedError);
      expect(magic.state.asked).not.toContain("eth_accounts");
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should refuse, asking for no signature, when Magic's login answer stops being exactly true after the client was made", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      (magic.state as { loggedIn: unknown }).loggedIn = "yes";
      const refused = await signer.signTransaction(tx(), NOTHING).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(InAppSignerUnavailableError);
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should refuse, asking for no signature, when Magic logged out after the client was made", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      magic.state.loggedIn = false;
      await expect(signer.signTransaction(tx(), NOTHING)).rejects.toThrow();
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should refuse, asking for no signature, when the attempt's own check fails right before", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      const ended = () => {
        throw new Error("the attempt ended");
      };
      await expect(signer.signTransaction(tx(), ended)).rejects.toThrow("the attempt ended");
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should ask the attempt's check after the login was proven again, with nothing awaited before Magic is asked", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      magic.state.asked.length = 0;
      let seen: string[] = [];
      await signer.signTransaction(tx(), () => void (seen = [...magic.state.asked]));
      expect(seen).toEqual(["eth_accounts", "eth_chainId"]);
      expect(magic.state.asked).toEqual(["eth_accounts", "eth_chainId", "eth_signTransaction"]);
    });
  });

  describe("when the page lets the client go", () => {
    it("should drop a signature Magic gives after it was let go", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      const gate = deferred();
      magic.state.gate = gate.promise;
      const signing = signer.signTransaction(tx(), NOTHING);
      await vi.waitFor(() => expect(magic.state.requests).toHaveLength(1));
      forgetMagicExcept(null);
      gate.release();
      await expect(signing).rejects.toThrow();
    });

    it("should ask nothing more of a client of an account that is no longer signed in", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      clearIdentity();
      await expect(signer.signTransaction(tx(), NOTHING)).rejects.toThrow();
      expect(magic.state.asked).not.toContain("eth_signTransaction");
      // The next signer makes a client of its own.
      await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      expect(connects).toHaveLength(2);
    });

    it("should say the sign-in ended, asking for no signature, once the page let the client go", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      forgetMagicExcept(null);
      await expect(signer.signTransaction(tx(), NOTHING)).rejects.toBeInstanceOf(SignInEndedError);
      expect(magic.state.asked).not.toContain("eth_signTransaction");
    });

    it("should keep the account it keeps whatever the case it is named in, and let another account's client go", async () => {
      const other = fakeMagic();
      const clients = [magic.client, other.client];
      setMagicConnectForTests(async (key, chainId) => {
        connects.push({ key, chainId });
        return clients.shift()!;
      });
      const kept = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      const dropped = await magicSigner(other.state.address, TEST_CHAIN, KEY);
      const checksummed = getAddress(magic.state.address);
      expect(checksummed).not.toBe(magic.state.address);
      forgetMagicExcept(checksummed);
      expect(await signedExactly(await kept.signTransaction(tx(), NOTHING), tx(), magic.state.address)).toBe(true);
      await expect(dropped.signTransaction(tx(), NOTHING)).rejects.toBeInstanceOf(SignInEndedError);
      expect(other.state.asked).not.toContain("eth_signTransaction");
      expect(connects).toHaveLength(2);
    });

    it("should keep the clients of the account it keeps", async () => {
      const signer = await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      forgetMagicExcept(magic.state.address);
      expect(await signedExactly(await signer.signTransaction(tx(), NOTHING), tx(), magic.state.address)).toBe(true);
    });

    it("should give up a client that takes too long to be made, and make a new one for the next signature", async () => {
      vi.useFakeTimers();
      const slow = deferred();
      setMagicConnectForTests(async (key, chainId) => {
        connects.push({ key, chainId });
        await slow.promise;
        return magic.client;
      });
      const first = magicSigner(magic.state.address, TEST_CHAIN, KEY);
      const refused = expect(first).rejects.toBeInstanceOf(DeadlineError);
      await vi.advanceTimersByTimeAsync(30_001);
      await refused;
      slow.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(magic.state.asked).not.toContain("eth_signTransaction");
      vi.useRealTimers();
      await magicSigner(magic.state.address, TEST_CHAIN, KEY);
      expect(connects).toHaveLength(2);
    });
  });

  describe("when it signs an offer", () => {
    const typed = (chainId: number) => ({
      domain: { name: "Typed check", version: "1", chainId, verifyingContract: `0x${"de".repeat(20)}` },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        Check: [{ name: "note", type: "string" }],
      },
      primaryType: "Check",
      message: { note: "a test" },
    });

    it("should sign as the account, with a client on the chain given", async () => {
      const signature = await magicSignTypedData(typed(TEST_CHAIN), magic.state.address, TEST_CHAIN, KEY, NOTHING);
      const { EIP712Domain: _domain, ...types } = typed(TEST_CHAIN).types;
      const by = await recoverTypedDataAddress({ ...typed(TEST_CHAIN), types, signature: signature as Hex } as never);
      expect(by.toLowerCase()).toBe(magic.state.address);
      expect(connects).toEqual([{ key: KEY, chainId: TEST_CHAIN }]);
    });

    it("should ask nothing when the attempt's own check fails right before", async () => {
      await expect(
        magicSignTypedData(typed(TEST_CHAIN), magic.state.address, TEST_CHAIN, KEY, () => {
          throw new Error("the attempt ended");
        }),
      ).rejects.toThrow("the attempt ended");
      expect(magic.state.asked).not.toContain("eth_signTypedData_v4");
    });

    it("should ask for no signature when Magic's login answer isn't exactly true", async () => {
      (magic.state as { loggedIn: unknown }).loggedIn = "yes";
      const refused = await magicSignTypedData(typed(TEST_CHAIN), magic.state.address, TEST_CHAIN, KEY, NOTHING).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(InAppSignerUnavailableError);
      expect(magic.state.asked).not.toContain("eth_signTypedData_v4");
    });

    it("should drop a signature Magic gives after the client was let go", async () => {
      const gate = deferred();
      magic.state.gate = gate.promise;
      const signing = magicSignTypedData(typed(TEST_CHAIN), magic.state.address, TEST_CHAIN, KEY, NOTHING);
      await vi.waitFor(() => expect(magic.state.asked).toContain("eth_signTypedData_v4"));
      forgetMagicExcept(null);
      gate.release();
      await expect(signing).rejects.toThrow();
    });
  });
});

describe("what is taken of Magic's answer to a signature", () => {
  const signed = async () => privateKeyToAccount(generatePrivateKey()).signTransaction({ type: "eip1559", chainId: 1, nonce: 1, to: `0x${"c3".repeat(20)}`, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });

  it("should take signed bytes, alone or under the answer's own `raw`", async () => {
    const raw = await signed();
    expect(signedBytes(raw)).toBe(raw);
    expect(signedBytes({ raw, tx: {} })).toBe(raw);
  });

  it("should refuse a hash, empty or malformed bytes, and anything not the answer's own `raw`", async () => {
    const raw = await signed();
    for (const answer of [`0x${"ab".repeat(32)}`, "0x", "0xabc", "nothing", raw.slice(2), { raw: 7 }, { rawTransaction: raw }, Object.create({ raw }), null, undefined, 7, [raw]]) {
      expect(() => signedBytes(answer), JSON.stringify(answer) ?? String(answer)).toThrow();
    }
  });
});
