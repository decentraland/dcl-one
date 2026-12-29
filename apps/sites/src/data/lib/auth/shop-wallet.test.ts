import { afterEach, describe, expect, it, vi } from "vitest";

const facts = vi.hoisted(() => ({
  inApp: null as { address: string; token: string } | null,
  injected: false,
  provider: null as unknown,
  recorded: null as "web3" | "managed" | null,
}));
vi.mock("./thirdweb/session", () => ({ getThirdwebSession: () => facts.inApp }));
vi.mock("./wallet", async (actual) => ({
  ...(await actual<typeof import("./wallet")>()),
  hasWallet: () => facts.injected,
  walletProvider: () => facts.provider,
}));

vi.mock("./signin-kind", () => ({ signInKindFor: () => facts.recorded }));

import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import { encodeFunctionData, erc721Abi } from "viem";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import { manaToken } from "@shop/market/lib/contracts";
import { NAME_PRICE_WEI } from "@shop/names/name";
import { approveCallData, sendRequestParams, type EthereumPurchaseIntent } from "@shop/market/lib/sendIntent";
import { currentWalletKind, managedShopProvider, playShopWallet, signerAway, sitesWalletKind, web3Usable } from "./shop-wallet";

const ACCOUNT = "0x" + "ab".repeat(20);

afterEach(() => {
  facts.inApp = null;
  facts.injected = false;
  facts.provider = null;
  facts.recorded = null;
});

describe("the in-world Shop's wallet in the web shell", () => {
  it("is the in-app wallet when this browser's in-app session is the login's account", async () => {
    facts.inApp = { address: ACCOUNT.toUpperCase().replace("0X", "0x"), token: "t" };
    facts.injected = true;
    const wallet = playShopWallet();
    expect(wallet.kind(ACCOUNT)).toBe("managed");
    const provider = wallet.provider(ACCOUNT);
    expect(await provider?.request({ method: "eth_accounts" })).toEqual([ACCOUNT]);
    await expect(provider?.request({ method: "eth_sendTransaction", params: [] })).rejects.toMatchObject({ code: 4200 });
  });

  it("is the browser wallet when the in-app session is another account's, or none", () => {
    const browser = { request: vi.fn() };
    facts.inApp = { address: "0x" + "cd".repeat(20), token: "t" };
    facts.injected = true;
    facts.provider = browser;
    expect(playShopWallet().kind(ACCOUNT)).toBe("web3");
    expect(playShopWallet().provider(ACCOUNT)).toBe(browser);
  });

  it("is none when nothing here can sign for the account", () => {
    expect(playShopWallet().kind(ACCOUNT)).toBeNull();
    expect(playShopWallet().provider(ACCOUNT)).toBeNull();
  });
});

describe("the web Shop's wallet kind: how the account signed in, never whether a wallet extension is installed", () => {
  const me = { signer: ACCOUNT };
  const other = { address: "0x" + "cd".repeat(20), token: "t" };

  it("follows the sign-in's record: a Magic or email account with MetaMask installed is managed, WalletConnect without one is web3", () => {
    expect(sitesWalletKind(me, { inApp: null, injected: true, recorded: "managed" })).toBe("managed");
    expect(sitesWalletKind(me, { inApp: null, injected: false, recorded: "web3" })).toBe("web3");
  });

  it("is managed while this browser holds the account's in-app session, whatever else is recorded", () => {
    expect(sitesWalletKind(me, { inApp: { address: ACCOUNT, token: "t" }, injected: true, recorded: "web3" })).toBe("managed");
    expect(sitesWalletKind(me, { inApp: other, injected: true, recorded: "web3" })).toBe("web3");
  });

  it("without a record (signed before it existed, or shared from another site) it guesses, for signing: web3 only with a browser wallet", () => {
    expect(sitesWalletKind(me, { inApp: null, injected: true })).toBe("web3");
    expect(sitesWalletKind(me, { inApp: null, injected: false })).toBe("managed");
    expect(sitesWalletKind(null, { inApp: null, injected: true, recorded: "web3" })).toBeNull();
  });
});

describe("the identity's kind from this browser's facts", () => {
  const me = { signer: ACCOUNT };

  it("reads the sign-in's record over the wallet extension", () => {
    facts.injected = true;
    facts.recorded = "managed";
    expect(currentWalletKind(me)).toBe("managed");
    facts.recorded = null;
    expect(currentWalletKind(me)).toBe("web3");
    facts.injected = false;
    facts.recorded = "web3";
    expect(currentWalletKind(me)).toBe("web3");
    expect(currentWalletKind(null)).toBeNull();
  });

  it("opens the Marketplace only to a recorded web3 sign-in with a wallet here: never a guess, a Magic account or WalletConnect gone", () => {
    facts.injected = true;
    facts.recorded = "web3";
    expect(web3Usable(me)).toBe(true);
    expect(playShopWallet().marketplace?.(ACCOUNT)).toBe(true);
    // A Magic or shared sign-in with MetaMask installed: managed by record, or only guessed.
    facts.recorded = "managed";
    expect(web3Usable(me)).toBe(false);
    facts.recorded = null;
    expect(web3Usable(me)).toBe(false);
    expect(playShopWallet().marketplace?.(ACCOUNT)).toBe(false);
    // WalletConnect: web3 by record, but nothing here to sign with.
    facts.injected = false;
    facts.recorded = "web3";
    expect(web3Usable(me)).toBe(false);
    expect(playShopWallet().marketplace?.(ACCOUNT)).toBe(false);
  });

  it("tells how an account signed in once nothing here signs as it, and never of a sign-in it only guesses", () => {
    // By email, with its in-app session gone; a browser wallet here isn't its signer.
    facts.recorded = "managed";
    expect(signerAway(me)).toBe("managed");
    facts.injected = true;
    expect(signerAway(me)).toBe("managed");
    facts.inApp = { address: ACCOUNT, token: "example-session-1" };
    expect(signerAway(me)).toBeNull();
    facts.inApp = null;
    // With a wallet: here, then WalletConnect or an extension that is gone.
    facts.recorded = "web3";
    expect(signerAway(me)).toBeNull();
    facts.injected = false;
    expect(signerAway(me)).toBe("web3");
    facts.recorded = null;
    expect(signerAway(me)).toBeNull();
  });
});

describe("the in-app wallet's Ethereum purchases", () => {
  const controller = landNetwork(1).nameController.toLowerCase();
  const mana = manaToken(1).address.toLowerCase();
  const intentFor = (account: string): EthereumPurchaseIntent => ({
    kind: "ethereumPurchase",
    account,
    chainId: 1,
    venue: { kind: "name", controller, name: "juanito" },
    approve: { token: mana, spender: controller, amount: NAME_PRICE_WEI, reset: false },
    fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
    clock: null,
  });
  const approveRequest = (intent: EthereumPurchaseIntent) => ({
    method: "eth_sendTransaction",
    params: [sendRequestParams({ chainId: 1, from: intent.account, to: mana, data: approveCallData(intent)!, value: 0n, gas: 60_000n, maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n })],
  });

  it("should send a confirmed step through its sender, for its own account", async () => {
    const send = vi.fn(async () => `0x${"ab".repeat(32)}`);
    const provider = managedShopProvider(ACCOUNT, vi.fn(), vi.fn(), send);
    const intent = intentFor(ACCOUNT);
    const live = () => true;
    await expect(intentProvider(provider, confirmIntent(intent), live).request(approveRequest(intent))).resolves.toBe(`0x${"ab".repeat(32)}`);
    expect(send).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({ to: mana }), expect.objectContaining({ kind: "ethereumPurchase" }), "approve", live);
  });

  it("should send nothing when its host handed it no sender (the in-world Shop, /play, the creators' pages)", async () => {
    const provider = managedShopProvider(ACCOUNT, vi.fn(), vi.fn());
    const intent = intentFor(ACCOUNT);
    await expect(intentProvider(provider, confirmIntent(intent), () => true).request(approveRequest(intent))).rejects.toMatchObject({ code: 4200 });
  });

  it("should send nothing on a plain request", async () => {
    const send = vi.fn();
    const provider = managedShopProvider(ACCOUNT, vi.fn(), vi.fn(), send);
    await expect(provider.request(approveRequest(intentFor(ACCOUNT)))).rejects.toMatchObject({ code: 4200 });
    expect(send).not.toHaveBeenCalled();
  });

  it("should refuse an intent confirmed for another account", async () => {
    const send = vi.fn();
    const other = "0x" + "cd".repeat(20);
    const provider = managedShopProvider(ACCOUNT, vi.fn(), vi.fn(), send);
    const intent = intentFor(other);
    await expect(intentProvider(provider, confirmIntent(intent), () => true).request(approveRequest(intent))).rejects.toMatchObject({ code: 4100 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("the in-app wallet's signature for a confirmed operation", () => {
  const collection = "0x00000000000000000000000000000000000000c0";
  const market = latestOffChainMarketplace(137).address;
  const grant = { kind: "operatorGrant", account: ACCOUNT, chainId: 137, registry: collection, operator: market } as const;
  const request = {
    method: "eth_signTypedData_v4",
    params: [
      ACCOUNT,
      JSON.stringify({
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "verifyingContract", type: "address" },
            { name: "salt", type: "bytes32" },
          ],
          MetaTransaction: [
            { name: "nonce", type: "uint256" },
            { name: "from", type: "address" },
            { name: "functionSignature", type: "bytes" },
          ],
        },
        domain: { name: "Decentraland Collection", version: "2", verifyingContract: collection, salt: `0x${(137).toString(16).padStart(64, "0")}` },
        primaryType: "MetaTransaction",
        message: { nonce: "0", from: ACCOUNT, functionSignature: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [market, true] }) },
      }),
    ],
  };
  const signedIn = (token: string) => (facts.inApp = { address: ACCOUNT, token });
  // The web Shop's word on a resale step, here one that always holds: what it decides is tested beside it (resaleAuthority).
  const allow = vi.fn(async () => () => true);
  const provider = (sign: Parameters<typeof managedShopProvider>[1], check: Parameters<typeof managedShopProvider>[2]) => managedShopProvider(ACCOUNT, sign, check, undefined, undefined, allow);

  it("is refused, with nothing signed, by a wallet no host handed the web Shop's word on a resale step", async () => {
    signedIn("example-session-1");
    const sign = vi.fn(async () => "0xsigned");
    await expect(intentProvider(managedShopProvider(ACCOUNT, sign, async () => undefined), confirmIntent(grant), () => true).request(request)).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  it("asks the web Shop's word with the step it is, and holds to its answer until the signature is handed back", async () => {
    signedIn("example-session-1");
    let holds = true;
    const sign = vi.fn(async () => ((holds = false), "0xsigned"));
    const word = vi.fn(async () => () => holds);
    await expect(intentProvider(managedShopProvider(ACCOUNT, sign, async () => undefined, undefined, undefined, word), confirmIntent(grant), () => true).request(request)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(word).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({ kind: "operatorGrant" }), expect.anything(), { kind: "resale", step: "grant", chainId: 137, contract: collection, tokenId: null });
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("is signed under the sign-in there when it was asked, which the signer gets to hold to", async () => {
    signedIn("example-session-1");
    const sign = vi.fn(async () => "0xsigned");
    await expect(intentProvider(provider(sign, async () => undefined), confirmIntent(grant), () => true).request(request)).resolves.toBe("0xsigned");
    expect(sign).toHaveBeenCalledWith(expect.anything(), ACCOUNT, { live: expect.any(Function), signIn: { kind: "thirdweb", token: "example-session-1" } });
  });

  it("is refused when the sign-in changed while the page-wide check read, before the signer is asked", async () => {
    signedIn("example-session-1");
    const sign = vi.fn(async () => "0xsigned");
    const check = vi.fn(async () => void signedIn("example-session-2"));
    await expect(intentProvider(provider(sign, check), confirmIntent(grant), () => true).request(request)).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  it("is not handed back when the sign-in changed while the signer signed", async () => {
    signedIn("example-session-1");
    const sign = vi.fn(async () => (signedIn("example-session-2"), "0xsigned"));
    await expect(intentProvider(provider(sign, async () => undefined), confirmIntent(grant), () => true).request(request)).rejects.toMatchObject({ code: 4100 });
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("is refused once the confirmation ended while the page-wide check read", async () => {
    signedIn("example-session-1");
    let live = true;
    const sign = vi.fn(async () => "0xsigned");
    const check = vi.fn(async () => void (live = false));
    await expect(intentProvider(provider(sign, check), confirmIntent(grant), () => live).request(request)).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(sign).not.toHaveBeenCalled();
  });
});
