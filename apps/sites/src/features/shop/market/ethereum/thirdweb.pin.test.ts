// @vitest-environment jsdom
// Pins what the email account's purchases need from the thirdweb SDK, against the SDK itself with the network faked:
// it adopts our sign-in token from the storage it is given (under `walletToken-<clientId>`, an internal name), keeps
// whatever it writes in that storage and never in the browser's, and signs exactly the transaction it is handed. A
// version bump that changes any of these fails here.
import { parseTransaction, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectInApp, forgetWalletsExcept, memoryStorage, type SignableTransaction, thirdwebSigner, tokenKey } from "./thirdweb";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb/session";

const CLIENT_ID = "test-client-id";
const TOKEN = "test-token-for-the-pin";

// Loading the SDK takes most of the time, and a busy machine takes longer than the default five seconds.
describe("the thirdweb in-app wallet", { timeout: 30_000 }, () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const account = key.address.toLowerCase();
  let authorizations: string[];
  let payloads: Record<string, string>[];
  let hosts: Set<string>;
  let analytics: string[];
  let realFetch: typeof fetch;

  beforeEach(() => {
    authorizations = [];
    payloads = [];
    hosts = new Set();
    analytics = [];
    realFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      hosts.add(url.hostname);
      if (url.pathname.endsWith("/event")) analytics.push(String(init?.body ?? ""));
      if (headers.get("authorization")) authorizations.push(headers.get("authorization")!);
      if (url.pathname.endsWith("/api/2024-05-05/accounts")) {
        return new Response(JSON.stringify({ id: "user", linkedAccounts: [{ type: "email", details: {} }], wallets: [{ address: key.address, type: "enclave", createdAt: "2026-01-01T00:00:00Z" }] }), { status: 200 });
      }
      if (url.pathname.endsWith("/api/v1/enclave-wallet/sign-transaction")) {
        const { transactionPayload: p } = JSON.parse(String(init?.body)) as { transactionPayload: Record<string, string> };
        payloads.push(p);
        const signature = await key.signTransaction({
          type: "eip1559",
          chainId: Number(BigInt(p.chainId!)),
          nonce: Number(BigInt(p.nonce!)),
          to: p.to as Hex,
          data: p.data as Hex,
          value: BigInt(p.value ?? "0x0"),
          gas: BigInt(p.gas!),
          maxFeePerGas: BigInt(p.maxFeePerGas!),
          maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas!),
        });
        return new Response(JSON.stringify({ signature }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it("should adopt the token from the storage it is given, read under its pinned key, and write nothing to the browser's", async () => {
    const storage = memoryStorage(CLIENT_ID, TOKEN);
    const read: string[] = [];
    const getItem = storage.getItem;
    storage.getItem = async (k) => {
      read.push(k);
      return getItem(k);
    };
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const openDb = vi.fn();
    vi.stubGlobal("indexedDB", { open: openDb });

    const signer = await connectInApp(account, 1, CLIENT_ID, TOKEN, storage);
    const tx: SignableTransaction = {
      chainId: 1,
      nonce: 7,
      to: "0x0f5d2fb29fb7d3cfee444a200298f468908cc942",
      data: "0x095ea7b3",
      value: 0n,
      gas: 60_000n,
      maxFeePerGas: 21_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    };
    const raw = await signer.signTransaction(tx, () => {});

    expect(signer.address).toBe(account);
    expect(read).toContain(tokenKey(CLIENT_ID));
    expect(authorizations.every((a) => a === `Bearer embedded-wallet-token:${TOKEN}`)).toBe(true);
    expect(authorizations.length).toBeGreaterThan(0);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(openDb).not.toHaveBeenCalled();
    // Signed exactly as handed: the SDK chose no nonce, gas or fee of its own.
    const parsed = parseTransaction(raw);
    expect(parsed).toMatchObject({ type: "eip1559", chainId: 1, nonce: 7, gas: 60_000n, maxFeePerGas: 21_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    expect(payloads).toHaveLength(1);
    // An attempt that ended asks the service for nothing more.
    await expect(
      signer.signTransaction(tx, () => {
        throw new Error("the attempt ended");
      }),
    ).rejects.toThrow("the attempt ended");
    expect(payloads).toHaveLength(1);
    // Who the SDK talks to: the in-app wallet's service, and its analytics, which stay on as they are on
    // decentraland.org. An event names the action, the chain, the wallet's kind and address; never the token.
    expect([...hosts].sort()).toEqual(["c.thirdweb.com", "embedded-wallet.thirdweb.com"]);
    expect(analytics.length).toBeGreaterThan(0);
    for (const body of analytics) {
      expect(body).not.toContain(TOKEN);
      expect(Object.keys(JSON.parse(body)).sort()).toEqual(["action", "chainId", "source", "walletAddress", "walletType"]);
    }
  });

  it("should forget another account's wallet, and its token with it, and keep this one's", async () => {
    vi.stubGlobal("__DCL_PUBLIC__", { thirdwebClientId: CLIENT_ID });
    setThirdwebSession({ token: TOKEN, address: account });
    try {
      const first = thirdwebSigner(account, 1);
      await first;
      forgetWalletsExcept(account.toUpperCase().replace("0X", "0x"));
      expect(thirdwebSigner(account, 1)).toBe(first);
      forgetWalletsExcept(`0x${"b2".repeat(20)}`);
      const second = thirdwebSigner(account, 1);
      expect(second).not.toBe(first);
      await second;
      forgetWalletsExcept(null);
      expect(thirdwebSigner(account, 1)).not.toBe(second);
      await thirdwebSigner(account, 1);
    } finally {
      setThirdwebSession(null);
      forgetWalletsExcept(null);
    }
  });

  it("should refuse a wallet that answers for another account", async () => {
    const other = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    await expect(connectInApp(other, 1, CLIENT_ID, TOKEN)).rejects.toThrow(/another account/);
  });

  it("should keep a token the SDK removes in its own map, signing nobody out", async () => {
    const storage = memoryStorage(CLIENT_ID, TOKEN);
    await storage.removeItem(tokenKey(CLIENT_ID));
    expect(storage.items.has(tokenKey(CLIENT_ID))).toBe(false);
    expect(globalThis.localStorage.getItem(tokenKey(CLIENT_ID))).toBeNull();
  });
});
