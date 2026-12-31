import { encodeFunctionData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardedGiftProvider } from "@play/shell/gift/guard";
import { collectionV2, ERC721_ABI } from "@shop/market/lib/contracts";

import { markMagicSession } from "./magic-session";
import { playShopWallet } from "./shop-wallet";
import { recordSignIn } from "./signin-kind";
import { managedSignIn, signedInAs, signTypedData } from "./typed-data";
import { setThirdwebSession } from "./thirdweb";

const magic = vi.hoisted(() => ({ isLoggedIn: vi.fn(), request: vi.fn() }));
vi.mock("magic-sdk", () => ({
  Magic: class {
    user = { isLoggedIn: magic.isLoggedIn };
    rpcProvider = { request: magic.request };
  },
}));
vi.mock("@magic-ext/oauth2", () => ({ OAuthExtension: class {} }));

const CLIENT_ID = "test-client-id";

function fakeLocalStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
  };
}

const salt = "0x" + (137).toString(16).padStart(64, "0");
const META_TX = {
  domain: {
    name: "Decentraland Marketplace",
    version: "2",
    verifyingContract: "0x480a0f4e360e8964e68858dd231c2922f1df45ef",
    salt,
  },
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
  primaryType: "MetaTransaction",
  message: { nonce: "0", from: "0x1111111111111111111111111111111111111111", functionSignature: "0x00" },
};

beforeEach(() => {
  process.env.THIRDWEB_CLIENT_ID = CLIENT_ID;
  const storage = fakeLocalStorage();
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage, ethereum: { request: vi.fn() }, __DCL_PUBLIC__: { magicApiKey: "pk_test" } });
  vi.resetAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.THIRDWEB_CLIENT_ID;
});

describe("unified signTypedData router", () => {
  it("routes the session address to the enclave (strips EIP712Domain, decodes chainId from salt) and refuses an address without a managed signing session", async () => {
    const from = "0x1111111111111111111111111111111111111111";
    setThirdwebSession({ token: "jwt-xyz", address: from });
    const f = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ signature: "0xenc" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", f);

    const wallet = playShopWallet();
    expect(wallet.kind(from)).toBe("managed");
    const sig = await wallet.provider(from)?.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(META_TX)] });
    expect(sig).toBe("0xenc");
    const call = f.mock.calls[0];
    expect(call).toBeDefined();
    const [url, init] = call as [string, RequestInit];
    expect(url).toBe("/internal/thirdweb-sign");
    const body = JSON.parse(init.body as string);
    expect(body.kind).toBe("typedData");
    expect(body.token).toBe("jwt-xyz");
    expect(body.from).toBe(from);
    expect(body.chainId).toBe(137);
    expect(body.typedData.types.EIP712Domain).toBeUndefined();
    expect(body.typedData.types.MetaTransaction).toBeDefined();

    await expect(
      signTypedData(META_TX, "0x2222222222222222222222222222222222222222"),
    ).rejects.toThrow("Your sign-in has ended. Sign in again.");
    expect(f).toHaveBeenCalledTimes(1);
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });
});

describe("the wallet for gifts in the web Explorer", () => {
  const sender = "0x1111111111111111111111111111111111111111";
  const recipient = "0x2222222222222222222222222222222222222222";
  const collection = collectionV2(137, META_TX.domain.verifyingContract);
  const transfer = encodeFunctionData({ abi: ERC721_ABI, functionName: "transferFrom", args: [sender, recipient, 1n] });
  const typed = {
    ...META_TX,
    domain: { ...META_TX.domain, name: collection.name, version: collection.version },
    message: { nonce: "0", from: sender, functionSignature: transfer },
  };
  const request = { method: "eth_signTypedData_v4", params: [sender, JSON.stringify(typed)] };
  // The in-app wallet signs a transfer only through the gift the player confirmed (the guard binds it), never on a
  // plain request.
  function signGift(provider = playShopWallet().provider(sender)!) {
    return guardedGiftProvider(provider, { from: sender, to: recipient, tokenId: 1n, chainId: 137, collection, current: () => true }).request(request);
  }

  it("refuses a gift's transfer asked of the in-app wallet directly", async () => {
    recordSignIn(sender, "managed");
    setThirdwebSession({ token: "sample-email-session", address: sender });
    const proxy = vi.fn(async () => new Response(JSON.stringify({ signature: "0x1234" })));
    vi.stubGlobal("fetch", proxy);
    await expect(playShopWallet().provider(sender)?.request(request)).rejects.toMatchObject({ code: 4100 });
    expect(proxy).not.toHaveBeenCalled();
  });

  it("passes a confirmed gift from an email login to its Thirdweb session", async () => {
    recordSignIn(sender, "managed");
    setThirdwebSession({ token: "sample-email-session", address: sender });
    const proxy = vi.fn(async () => new Response(JSON.stringify({ signature: "0x1234" })));
    vi.stubGlobal("fetch", proxy);
    await expect(signGift()).resolves.toBe("0x1234");
    expect(proxy).toHaveBeenCalledOnce();
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  it("uses the social sign-in's account even when an extension is installed", async () => {
    recordSignIn(sender, "managed");
    markMagicSession();
    magic.isLoggedIn.mockResolvedValue(true);
    magic.request.mockResolvedValueOnce([sender]).mockResolvedValueOnce("0xsigned");
    const wallet = playShopWallet();
    expect(wallet.kind(sender)).toBe("managed");
    expect(await signGift()).toBe("0xsigned");
    expect(magic.request).toHaveBeenLastCalledWith(request);
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  it.each([
    [false, sender],
    [true, "0x2222222222222222222222222222222222222222"],
  ] as const)("rejects an ended or switched social session before signing (%s, %s)", async (live, account) => {
    recordSignIn(sender, "managed");
    markMagicSession();
    magic.isLoggedIn.mockResolvedValue(live);
    magic.request.mockResolvedValue([account]);
    await expect(signGift()).rejects.toMatchObject({ code: 4100 });
    expect(magic.request).not.toHaveBeenCalledWith(request);
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", "yes"],
    ["a number", 1],
  ] as const)("rejects a social session whose login answer is %s, not exactly true, before signing", async (_, loggedIn) => {
    recordSignIn(sender, "managed");
    markMagicSession();
    magic.isLoggedIn.mockResolvedValue(loggedIn);
    magic.request.mockResolvedValue([sender]);
    await expect(signGift()).rejects.toMatchObject({ code: 4100 });
    expect(magic.request).not.toHaveBeenCalled();
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  it("stops if the site signs out while Magic checks its account", async () => {
    recordSignIn(sender, "managed");
    markMagicSession();
    magic.isLoggedIn.mockResolvedValue(true);
    magic.request.mockImplementationOnce(async () => {
      localStorage.clear();
      return [sender];
    });
    await expect(signGift()).rejects.toMatchObject({ code: 4100 });
    expect(magic.request).toHaveBeenCalledOnce();
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });

  it("keeps a managed sign-in without a signer off the installed extension", async () => {
    recordSignIn(sender, "managed");
    expect(playShopWallet().provider(sender)).toBeNull();
    setThirdwebSession({ token: "example", address: sender });
    const emailWallet = playShopWallet().provider(sender)!;
    setThirdwebSession(null);
    await expect(signGift(emailWallet)).rejects.toMatchObject({ code: 4100 });
    expect(window.ethereum?.request).not.toHaveBeenCalled();
  });
});

describe("the sign-in a confirmation is held to", () => {
  const account = "0x1111111111111111111111111111111111111111";

  it("holds while its thirdweb session lasts, and ends for good on a new one of the same account or a sign-out", () => {
    recordSignIn(account, "managed");
    setThirdwebSession({ token: "example-session-1", address: account });
    const renewed = signedInAs(account);
    const signedOut = signedInAs(account);
    expect([renewed(), signedOut()]).toEqual([true, true]);
    setThirdwebSession({ token: "example-session-2", address: account });
    expect(renewed()).toBe(false);
    setThirdwebSession({ token: "example-session-1", address: account });
    expect(renewed()).toBe(false);
    setThirdwebSession(null);
    expect(signedOut()).toBe(false);
  });

  it("holds while its Magic sign-in lasts, and ends on the next one or on a thirdweb session taking over", () => {
    recordSignIn(account, "managed");
    markMagicSession();
    const next = signedInAs(account);
    const takenOver = signedInAs(account);
    expect([next(), takenOver()]).toEqual([true, true]);
    setThirdwebSession({ token: "example-session-1", address: account });
    expect(takenOver()).toBe(false);
    setThirdwebSession(null);
    markMagicSession();
    expect(next()).toBe(false);
  });

  it("holds for a browser wallet's account, which has no sign-in here to change", () => {
    const held = signedInAs(account);
    setThirdwebSession({ token: "example-session-1", address: "0x2222222222222222222222222222222222222222" });
    expect(held()).toBe(true);
  });
});

describe("a confirmed operation's signature, held to the sign-in it began under", () => {
  const from = "0x1111111111111111111111111111111111111111";
  const answering = (signature: string, during: () => void = () => {}) =>
    vi.fn(async () => {
      during();
      return new Response(JSON.stringify({ signature }));
    });

  it("is made by that thirdweb session alone, and not handed back once another took its place", async () => {
    recordSignIn(from, "managed");
    setThirdwebSession({ token: "example-session-1", address: from });
    const first = managedSignIn(from);
    const proxy = answering("0xenc");
    vi.stubGlobal("fetch", proxy);
    await expect(signTypedData(META_TX, from, { live: () => true, signIn: first })).resolves.toBe("0xenc");
    // A new sign-in of the same account before the signer is asked: nothing is asked.
    setThirdwebSession({ token: "example-session-2", address: from });
    await expect(signTypedData(META_TX, from, { live: () => true, signIn: first })).rejects.toMatchObject({ code: 4100 });
    expect(proxy).toHaveBeenCalledTimes(1);
    // One while the proxy signs: what it answers is dropped.
    const second = managedSignIn(from);
    vi.stubGlobal("fetch", answering("0xlate", () => setThirdwebSession({ token: "example-session-3", address: from })));
    await expect(signTypedData(META_TX, from, { live: () => true, signIn: second })).rejects.toMatchObject({ code: 4100 });
  });

  it("is made by that Magic sign-in alone: a thirdweb session or the next Magic sign-in during its proof stops it", async () => {
    recordSignIn(from, "managed");
    for (const during of [() => setThirdwebSession({ token: "example-session-1", address: from }), () => markMagicSession()]) {
      setThirdwebSession(null);
      markMagicSession();
      const pinned = managedSignIn(from);
      magic.isLoggedIn.mockResolvedValue(true);
      magic.request.mockReset().mockImplementationOnce(async () => {
        during();
        return [from];
      });
      await expect(signTypedData(META_TX, from, { live: () => true, signIn: pinned })).rejects.toMatchObject({ code: 4100 });
      expect(magic.request).toHaveBeenCalledTimes(1);
    }
  });

  it("takes a confirmation only whole: its end without the sign-in it was confirmed under doesn't compile", () => {
    // @ts-expect-error a confirmed signature names the sign-in it was confirmed under
    const half = () => signTypedData(META_TX, from, { live: () => true });
    expect(half).toBeTypeOf("function");
  });

  it("never signs a confirmed operation with the developer identity, which signs one that wasn't confirmed", async () => {
    // A developer identity on a dev host: the burner key this browser keeps for its address.
    const pk = generatePrivateKey();
    const dev = privateKeyToAccount(pk).address.toLowerCase();
    window.localStorage.setItem("dcl:auth:dev-signer-pk:v1", pk);
    vi.stubGlobal("window", { ...window, location: { hostname: "localhost" } });
    await expect(signTypedData(META_TX, dev)).resolves.toMatch(/^0x[0-9a-f]{130}$/);
    await expect(signTypedData(META_TX, dev, { live: () => true, signIn: null })).rejects.toMatchObject({ code: 4100 });
  });

  it("asks nothing with no sign-in to hold to, nor once its confirmation ended", async () => {
    const proxy = answering("0xenc");
    vi.stubGlobal("fetch", proxy);
    await expect(signTypedData(META_TX, from, { live: () => true, signIn: null })).rejects.toMatchObject({ code: 4100 });
    recordSignIn(from, "managed");
    setThirdwebSession({ token: "example-session-1", address: from });
    await expect(signTypedData(META_TX, from, { live: () => false, signIn: managedSignIn(from) })).rejects.toMatchObject({ name: "ReviewEndedError" });
    expect(proxy).not.toHaveBeenCalled();
  });
});
