import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeFunctionData, erc20Abi, maxUint256, verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy } from "viem/chains";
import { CALLS } from "./asked.mts";
import { AMOY_MANA } from "./contracts.mts";
import { cancelCall, cancelLeftOpen, permissionsNow, permit, permitOnly } from "./direct.mts";
import type { Context, Person } from "./scenarios.mts";
import { TYPES } from "./staged.mts";
import { MARKETPLACE, STORE } from "./stops.mts";
import { testnetWallet } from "./wallet.mts";

const ITEMS = `0x${"cc".repeat(20)}`;
const ZEROS = `0x${"0".repeat(64)}`;
const KEY = generatePrivateKey();
const { address: SIGNER } = privateKeyToAccount(KEY);
/** A trade as a page asks a wallet to sign it. */
const asked = (salt: string) => ({
  domain: { name: "DecentralandMarketplacePolygon", version: "1.0.0", verifyingContract: MARKETPLACE, salt: `0x${polygonAmoy.id.toString(16).padStart(64, "0")}` },
  types: TYPES,
  primaryType: "Trade",
  message: {
    checks: { uses: "1", expiration: "2000000", effective: "1000000", salt: `0x${salt.repeat(32)}`, contractSignatureIndex: "2", signerSignatureIndex: "3", allowedRoot: ZEROS, externalChecks: [] },
    sent: [{ assetType: "3", contractAddress: ITEMS, value: "12", extra: "0x" }],
    received: [{ assetType: "1", contractAddress: AMOY_MANA, value: "1000", extra: "0x", beneficiary: SIGNER }],
  },
});
const signed = (byte: string) => ({ what: `to sign ${byte}`, contract: MARKETPLACE as Hex, signature: `0x${byte.repeat(65)}` as Hex, message: asked(byte).message });

/** A wallet that sends, and a chain that keeps what it sent. */
const chain = (holds = false) => {
  const on = new Map<string, bigint>();
  /** What the wallet fails to send: calls whose data has any of these in it. */
  const fails: string[] = [];
  const calls: { to: string; data: Hex }[] = [];
  const wallet = {
    address: SIGNER, holds, sent: [] as Hex[], signed: [] as ReturnType<typeof signed>[],
    sendOwn: async ({ to, data }: { to: string; data: Hex }) => {
      if (fails.some((f) => data.includes(f))) throw new Error("no funds for gas");
      calls.push({ to, data });
      const hash = `0x${String(calls.length).padStart(64, "0")}` as Hex;
      if (to === AMOY_MANA) {
        const [spender, wei] = decodeFunctionData({ abi: erc20Abi, data }).args as [string, bigint];
        if (wei) on.set(spender.toLowerCase(), wei);
        else on.delete(spender.toLowerCase());
      }
      wallet.sent.push(hash);
      return hash;
    },
  };
  const amoy = {
    readContract: async ({ functionName, args }: { functionName: string; args: string[] }) => (functionName === "allowance" ? (on.get(args[1]!.toLowerCase()) ?? 0n) : false),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === late) throw new Error("Timed out while waiting for the transaction");
      return { status: "success" };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => ({ input: calls[Number(BigInt(hash)) - 1]!.data }),
  };
  const late = `0x${"f".repeat(64)}`;
  const x = { name: "A", address: wallet.address, wallet, relay: [] as { hash: string }[] } as unknown as Person;
  return { on, calls, fails, late, wallet, x, c: { amoy, item: { contract: ITEMS, itemId: "0" }, sites: "https://testnet.example.com", a: x, b: {} } as unknown as Context };
};

describe("cancelCall", () => {
  it("names the trade exactly as its wallet signed it", async () => {
    const wallet = testnetWallet({ key: KEY });
    await wallet.request({ method: "eth_signTypedData_v4", params: [SIGNER, JSON.stringify(asked("ab"))] });
    const [trade] = wallet.signed;
    const { functionName, args } = decodeFunctionData({ abi: CALLS, data: cancelCall(SIGNER, trade!) });
    const [named] = args![0] as unknown as [{ signer: Hex; signature: Hex; checks: object; sent: object[]; received: object[] }];
    assert.deepEqual([functionName, named.signer, trade!.contract], ["cancelSignature", SIGNER, MARKETPLACE]);
    const { domain, types, primaryType } = asked("ab");
    assert.ok(await verifyTypedData({ address: SIGNER, domain, types, primaryType, message: { checks: named.checks, sent: named.sent, received: named.received }, signature: named.signature } as never));
  });
});

describe("permissions", () => {
  it("are turned on or off only when they aren't so already", async () => {
    const { c, x, calls } = chain();
    const store = { what: "MANA", for: STORE } as const;
    assert.deepEqual([await permit(c, x, store, true), await permit(c, x, store, true), await permit(c, x, store, false)], [true, false, true]);
    assert.equal(calls.length, 2);
  });
  it("go back to what they were, both the ones turned on and the ones turned off", async () => {
    const { c, x, on, wallet } = chain();
    on.set(STORE, maxUint256);
    const back = await permissionsNow(c, "A", wallet as never);
    await permit(c, x, { what: "MANA", for: STORE }, false);
    await permit(c, x, { what: "MANA", for: MARKETPLACE }, true);
    assert.deepEqual(await back(), { said: "A's permissions: 2 put back", left: [] });
    assert.deepEqual([...on], [[STORE, maxUint256]]);
    assert.deepEqual(await back(), { said: "A's permissions: none to put back", left: [] });
  });
  it("go back to the same amount, and one with no limit isn't given again once some of it is spent", async () => {
    const { c, on, calls, wallet } = chain();
    on.set(STORE, 500n).set(MARKETPLACE, maxUint256);
    const back = await permissionsNow(c, "A", wallet as never);
    on.set(STORE, 200n).set(MARKETPLACE, maxUint256 - 300n);
    await back();
    assert.deepEqual([[...on], calls.length], [[[STORE, 500n], [MARKETPLACE, maxUint256 - 300n]], 1]);
  });
  it("go back also after one that fails, which is named", async () => {
    const { c, x, on, fails, wallet } = chain();
    const back = await permissionsNow(c, "A", wallet as never);
    await permit(c, x, { what: "MANA", for: MARKETPLACE }, true);
    await permit(c, x, { what: "MANA", for: STORE }, true);
    fails.push(MARKETPLACE.slice(2));
    const { said, left } = await back();
    assert.deepEqual([said, left, [...on.keys()]], ["A's permissions: 1 put back", ["A's permission for Marketplace V3 to spend its MANA may not be as it was: no funds for gas"], [MARKETPLACE]]);
  });
  it("are left as a list says, with no other on", async () => {
    const { c, x, on } = chain();
    on.set(STORE, maxUint256);
    await permitOnly(c, x, [{ what: "MANA", for: MARKETPLACE }]);
    assert.deepEqual([...on.keys()], [MARKETPLACE]);
  });
});

describe("cancelLeftOpen", () => {
  it("cancels what nobody took or cancelled in the run, once", async () => {
    const { c, x, calls, wallet } = chain();
    const [closed, open] = [signed("ab"), signed("cd")];
    await wallet.sendOwn({ to: MARKETPLACE, data: cancelCall(SIGNER, closed) });
    wallet.signed.push(closed, open);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
    assert.deepEqual([calls.at(-1), calls.length], [{ to: MARKETPLACE, data: cancelCall(SIGNER, open) }, 2]);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: [] });
  });
  it("goes on past one that can't be cancelled, and names it", async () => {
    const { c, x, fails, wallet } = chain();
    wallet.signed.push(signed("ab"), signed("cd"));
    fails.push("ab".repeat(65));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: ["what A was asked to sign ab may still be open: no funds for gas"] });
  });
  it("takes one whose transaction isn't mined yet as open", async () => {
    const { c, x, late, wallet } = chain();
    wallet.signed.push(signed("ab"));
    x.relay.push({ status: 200, hash: late as Hex });
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
  });
});
