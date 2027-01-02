import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zeroAddress, decodeFunctionData, encodeFunctionData, encodeAbiParameters, erc20Abi, maxUint256, verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import { CALLS, COUPON_CALLS } from "./asked.mts";
import { AMOY_COUPON_MANAGER, AMOY_DISCOUNTS, AMOY_MANA, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_MASKS, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { oneStoreCancellation, cancelCall, cancelLeftOpen, endCall, givenBack, isSet, LATE_MS, permissionsNow, permissionsOf, permit, permitMana, permitOnly, putBack } from "./direct.mts";
import { emailAccept, emailRent, emailPurchase, listingStarted } from "./email-cases.mts";
import { bidPermission, maskPermission } from "./masks.mts";
import { SEPOLIA } from "./places.mts";
import type { Context, Person, Step } from "./scenarios.mts";
import { TYPES } from "./staged.mts";
import { MARKETPLACE, STORE } from "./stops.mts";
import { testnetWallet, type SignedTrade } from "./wallet.mts";

const ITEMS = `0x${"cc".repeat(20)}`;
const ZEROS = `0x${"0".repeat(64)}` as Hex;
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

/** A creator's discount, as the Shop asks a wallet to sign it. */
const discount = () => ({
  domain: { name: "CouponManager", version: "1.0.0", verifyingContract: AMOY_COUPON_MANAGER, salt: `0x${polygonAmoy.id.toString(16).padStart(64, "0")}` },
  types: { Coupon: [{ name: "checks", type: "Checks" }, { name: "couponAddress", type: "address" }, { name: "data", type: "bytes" }], Checks: TYPES.Checks, ExternalCheck: TYPES.ExternalCheck },
  primaryType: "Coupon",
  message: { checks: asked("ef").message.checks, couponAddress: AMOY_DISCOUNTS, data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "bytes32" }], [1n, 200_000n, ZEROS]) },
});

/** A wallet that sends, and a chain that keeps what it sent. */
const chain = (holds = false) => {
  const on = new Map<string, bigint>();
  /** What the wallet fails to send: calls whose data has any of these in it. */
  const fails: string[] = [];
  const calls: { to: string; data: Hex }[] = [];
  const wallet = {
    address: SIGNER, holds, sent: [] as Hex[], signed: [] as ReturnType<typeof signed>[], discounts: [] as SignedTrade[], rentals: [] as { what: string; contract: Hex; tokenId: string; index: string }[],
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
    chain: polygonAmoy,
    readContract: async ({ functionName, args }: { functionName: string; args: string[] }) => (functionName === "allowance" ? (on.get(args[1]!.toLowerCase()) ?? 0n) : false),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === late) throw new Error("Timed out while waiting for the transaction");
      return { status: "success" };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => ({ to: calls[Number(BigInt(hash)) - 1]!.to, input: calls[Number(BigInt(hash)) - 1]!.data }),
  };
  const late = `0x${"f".repeat(64)}`;
  const x = { name: "A", address: wallet.address, wallet, relay: [] as { hash: string }[] } as unknown as Person;
  return { on, calls, fails, late, wallet, x, c: { chain: amoy, item: { contract: ITEMS, itemId: "0" }, sites: "https://testnet.example.com", a: x, b: {} } as unknown as Context };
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
  it("go back only once what the batch sent is mined, and say so when some may still be", async () => {
    const { c, x, on, late, wallet } = chain();
    on.set(STORE, 500n);
    const back = await permissionsNow(c, "A", wallet as never);
    const read = c.chain.readContract;
    // The page's own approval is mined while the batch ends.
    const slow = `0x${"5".repeat(64)}` as Hex;
    Object.assign(c.chain, {
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (hash === late) throw new Error("Timed out while waiting for the transaction");
        if (hash === slow) await new Promise((done) => setTimeout(done, 20)).then(() => on.set(STORE, 900n));
        return { status: "success" };
      },
      readContract: read,
    });
    const after = async (...sent: (Hex | null)[]) => {
      const told: { said: string; left: string[] }[] = [];
      await putBack([{ chain: c.chain, sent, back }], (b) => void told.push(b));
      return told;
    };
    assert.deepEqual(await after(slow), [{ said: "A's permissions: 1 put back", left: [] }]);
    assert.equal(on.get(STORE), 500n);
    assert.deepEqual((await after(late as Hex))[0]!.left, ["A's permissions may not stay as they were: a transaction of the batch may still be mined"]);
    assert.deepEqual((await after(slow, null, late as Hex))[0]!.left, ["A's permissions may not stay as they were: 2 transactions of the batch may still be mined"]);
    assert.equal(x.name, "A");
  });
  it("of each wallet wait for what it sent, all at the same time, and only one's own are in doubt", async () => {
    const steps: string[] = [];
    const wallet = (name: string, sent: (Hex | null)[]) => ({
      sent,
      chain: { waitForTransactionReceipt: async () => (steps.push(`${name} waits`), await new Promise((done) => setTimeout(done, 5)), steps.push(`${name} is mined`), {}) } as never,
      back: async (late: number) => (steps.push(`${name} goes back`), { said: `${name}: ${late}`, left: [] }),
    });
    const one = `0x${"1".repeat(64)}` as Hex;
    const told: string[] = [];
    await putBack([wallet("A", [one]), wallet("B", [one, null])], ({ said }) => void told.push(said));
    assert.deepEqual(told, ["A: 0", "B: 1"]);
    assert.deepEqual(steps, ["A waits", "B waits", "A is mined", "B is mined", "A goes back", "B goes back"]);
  });
  it("are left as a list says, with no other on", async () => {
    const { c, x, on } = chain();
    on.set(STORE, maxUint256);
    await permitOnly(c, x, [{ what: "MANA", for: MARKETPLACE }]);
    assert.deepEqual([...on.keys()], [MARKETPLACE]);
  });
});

describe("cancelLeftOpen", () => {
  it("recognizes Create's one cancellation with no recipient on the sent asset", async () => {
    const { c, x, wallet, calls } = chain();
    const order = signed("ab");
    wallet.signed.push(order);
    const data = cancelCall(SIGNER, order);
    const decoded = decodeFunctionData({ abi: CALLS, data });
    if (decoded.functionName !== "cancelSignature") throw new Error();
    const first = decoded.args[0][0]!;
    const cancel = encodeFunctionData({ abi: CALLS, functionName: "cancelSignature",
      args: [[{ ...first, sent: first.sent.map(a => ({ ...a, beneficiary: zeroAddress })) }]] });
    calls.push({ to: MARKETPLACE, data: cancel });
    x.relay.push({ status: 200, hash: "0x1" });
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: [] });
    assert.equal(calls.length, 1);
  });
  for (const outcome of ["lost", "pending", "refused", "before confirmation"]) {
    it("uses one cancellation budget when the page stopped " + outcome, async () => {
      const { c, x, wallet, calls, late } = chain();
      Object.assign(wallet, { wanted: [] });
      wallet.signed.push(signed("ab"));
      oneStoreCancellation(x);
      if (outcome === "lost") x.relayed = [Promise.resolve(null)];
      if (outcome === "pending") wallet.sent.push(late as Hex);
      if (outcome === "refused") x.relayed = [Promise.resolve("none")];
      const result = await cancelLeftOpen(c, x);
      const unknown = outcome === "lost" || outcome === "pending";
      assert.equal(calls.length, unknown ? 0 : 1);
      if (unknown) assert.match(result.left.join(" "), /Reconcile/);
      else assert.deepEqual(result, { cancelled: 1, left: [] });
    });
  }
  it("skips a public V3 listing only when the marketplace confirms someone used it", async () => {
    for (const uses of [1n, 0n, null]) {
      const { c, x, calls } = chain();
      c.chain = { chain: sepolia, readContract: async ({ functionName, address, args }: { functionName: string; address: string; args: Hex[] }) => {
        assert.deepEqual([functionName, address, args], ["signatureUses", SEPOLIA.marketplace, [ZEROS]]);
        if (uses === null) throw new Error("unavailable");
        return uses;
      }, waitForTransactionReceipt: c.chain.waitForTransactionReceipt } as unknown as Context["chain"];
      x.wallet.signed.push({ ...signed("ab"), contract: SEPOLIA.marketplace, usageKey: ZEROS });
      const result = await cancelLeftOpen(c, x);
      assert.deepEqual(result.left, []);
      assert.equal(calls.length, uses ? 0 : 1);
    }
  });
  it("takes the run's own purchase of a public listing as its end, whatever the marketplace answers", async () => {
    for (const change of [false, true]) {
      const { c, x, calls } = chain();
      Object.assign(c.chain, { chain: sepolia, readContract: async () => { if (change) return 0n; throw new Error("unavailable"); } });
      const listing = { ...signed("ab"), contract: SEPOLIA.marketplace as Hex, usageKey: ZEROS as Hex };
      x.wallet.signed.push(listing);
      const decoded = decodeFunctionData({ abi: CALLS, data: cancelCall(SIGNER, listing) });
      assert.equal(decoded.functionName, "cancelSignature");
      const trade = decoded.args[0][0]!, sent = trade.sent.map(s => ({ ...s, beneficiary: ITEMS as Hex, value: s.value + BigInt(change) }));
      calls.push({ to: SEPOLIA.marketplace, data: encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{ ...trade, sent }]] }) });
      x.relay.push({ status: 200, hash: ("0x" + "1".padStart(64, "0")) as Hex });
      assert.equal((await cancelLeftOpen(c, x)).cancelled, Number(change));
    }
  });
  it("cancels what nobody took or cancelled in the run, once", async () => {
    const { c, x, calls, wallet } = chain();
    const [closed, open] = [signed("ab"), signed("cd")];
    await wallet.sendOwn({ to: MARKETPLACE, data: cancelCall(SIGNER, closed) });
    wallet.signed.push(closed, open);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
    assert.deepEqual([calls.at(-1), calls.length], [{ to: MARKETPLACE, data: cancelCall(SIGNER, open) }, 2]);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: [] });
  });
  it("ends a discount too, on its own contract and just as it was signed, unless the run did", async () => {
    const { c, x, calls, wallet } = chain();
    const creator = testnetWallet({ key: KEY });
    await creator.request({ method: "eth_signTypedData_v4", params: [SIGNER, JSON.stringify(discount())] });
    assert.deepEqual([creator.signed.length, creator.discounts.length], [0, 1]);
    const [made] = creator.discounts;
    const { args } = decodeFunctionData({ abi: COUPON_CALLS, data: endCall(made!) });
    const { domain, types, primaryType, message } = discount();
    assert.ok(await verifyTypedData({ address: SIGNER, domain, types, primaryType, message: { ...message, checks: args[0][0]!.checks, data: args[0][0]!.data }, signature: args[0][0]!.signature } as never));
    wallet.discounts.push(made!);
    Object.assign(wallet, { wanted: [] });
    oneStoreCancellation(x);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
    assert.deepEqual(calls, [{ to: AMOY_COUPON_MANAGER, data: endCall(made!) }]);
    assert.deepEqual([await cancelLeftOpen(c, x), calls.length], [{ cancelled: 0, left: [] }, 1]);
    c.chain.getTransaction = async () => { throw new Error("unavailable"); };
    assert.match((await cancelLeftOpen(c, x)).left.join(" "), /Reconcile/);
    assert.equal(calls.length, 1);
  });
  it("goes on past one that can't be cancelled, and names it", async () => {
    const { c, x, fails, wallet } = chain();
    wallet.signed.push(signed("ab"), signed("cd"));
    fails.push("ab".repeat(65));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: ["what A was asked to sign ab may still be open: no funds for gas"] });
  });
  it("leaves one that the relay took or cancelled for its wallet", async () => {
    const { c, x, calls, wallet } = chain();
    wallet.signed.push(signed("ab"));
    calls.push({ to: MARKETPLACE, data: cancelCall(SIGNER, signed("ab")) });
    x.relay.push({ status: 200, hash: `0x${"1".padStart(64, "0")}` });
    assert.deepEqual([await cancelLeftOpen(c, x), calls.length], [{ cancelled: 0, left: [] }, 1]);
  });
  it("only looks for a timed-out receipt when the relay parser identified a hash", async () => {
    const { c, x, calls, wallet } = chain();
    const trade = signed("ab");
    wallet.signed.push(trade);
    x.relay.push({ status: 504, hash: null, message: "transaction 0x" + "1".padStart(64, "0") });
    calls.push({ to: MARKETPLACE, data: cancelCall(SIGNER, trade) });
    assert.equal((await cancelLeftOpen(c, x)).cancelled, 1);
  });
  for (const result of ["success", "reverted", "timeout", "unrelated"] as const) {
    it(`checks the transaction named in a relay 504 before cancelling (${result})`, async (t) => {
      const { c, x, calls, wallet } = chain();
      const trade = signed("ab");
      wallet.signed.push(trade);
      const hash = `0x${"1".padStart(64, "0")}` as Hex;
      x.relay.push({ status: 504, hash: null, unconfirmed: hash });
      calls.push({ to: MARKETPLACE, data: cancelCall(SIGNER, result === "unrelated" ? signed("cd") : trade) });
      const wait = c.chain.waitForTransactionReceipt;
      const checked: { hash: Hex; timeout?: number; calls: number }[] = [];
      t.mock.method(c.chain, "waitForTransactionReceipt", async (request: { hash: Hex; timeout?: number }) => {
        if (request.hash !== hash) return wait(request);
        checked.push({ ...request, calls: calls.length });
        if (result === "timeout") throw new Error("receipt timed out");
        return { status: result === "reverted" ? "reverted" : "success" };
      });
      const notes: string[] = [];
      const cleanup = await cancelLeftOpen(c, x, (text) => notes.push(text));
      assert.deepEqual(checked, [{ hash, timeout: LATE_MS, calls: 1 }]);
      const sent = result === "success" ? 0 : 1;
      assert.deepEqual([cleanup, calls.length], [{ cancelled: sent, left: [] }, 1 + sent]);
      if (result === "success") assert.match(notes.join(" "), /already.*no second cancellation/i);
      if (result === "timeout") assert.match(notes.join(" "), /unknown/i);
    });
  }
  for (const mismatch of ["destination", "action", "zero uses", "discount", "relayed cancellation"]) {
    it("checks the target and action of a successful receipt with the same signature for " + mismatch, async () => {
      const { c, x, wallet, calls } = chain();
      const trade = signed("ab");
      const hash = ("0x" + "1".padStart(64, "0")) as Hex;
      x.relay.push({ status: 504, hash: null, unconfirmed: hash });
      if (mismatch === "discount") {
        const creator = testnetWallet({ key: KEY });
        await creator.request({ method: "eth_signTypedData_v4", params: [SIGNER, JSON.stringify(discount())] });
        const made = creator.discounts[0]!;
        wallet.discounts.push(made);
        calls.push({ to: made.contract, data: ("0x12345678" + made.signature.slice(2)) as Hex });
      } else {
        const sale = mismatch === "zero uses";
        const contract = sale ? SEPOLIA.marketplace : MARKETPLACE;
        if (sale) Object.assign(c.chain, { chain: sepolia, readContract: async () => 0n });
        x.wallet.signed.push({ ...trade, contract, ...(sale ? { usageKey: ZEROS } : {}) });
        const cancel = cancelCall(SIGNER, trade);
        const { envelope } = await import("./polygon-relay.mts");
        const data = mismatch === "relayed cancellation" ? envelope(SIGNER, cancel, trade.signature, false) :
          mismatch === "destination" ? cancel : ("0x12345678" + cancel.slice(10)) as Hex;
        calls.push({ to: mismatch === "destination" ? ITEMS : contract, data });
      }
      const count = mismatch === "relayed cancellation" ? 0 : 1;
      assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: count, left: [] });
      assert.equal(calls.length, 1 + count);
    });
  }
  it("skips a consumed single-use trade only when its signed terms match", async () => {
    for (const change of [false, true]) {
      const { c, x, calls, wallet } = chain();
      const offer = signed("ab");
      wallet.signed.push(offer);
      const decoded = decodeFunctionData({ abi: CALLS, data: cancelCall(SIGNER, offer) });
      assert.equal(decoded.functionName, "cancelSignature");
      const trade = decoded.args[0][0]!;
      const sent = trade.sent.map(s => ({ ...s, beneficiary: ITEMS as Hex, value: s.value + BigInt(change) }));
      const data = encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{ ...trade, sent }]] });
      calls.push({ to: MARKETPLACE, data });
      x.relay.push({ status: 200, hash: ("0x" + "1".padStart(64, "0")) as Hex });
      assert.equal((await cancelLeftOpen(c, x)).cancelled, Number(change));
    }
  });
  it("takes one whose transaction isn't mined yet as open", async () => {
    const { c, x, late, wallet } = chain();
    wallet.signed.push(signed("ab"));
    x.relay.push({ status: 200, hash: late as Hex });
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
  });
});

describe("the LAND that B sells to an email account", () => {
  const closing = (purchased: boolean | null, broke = false, steps: (c: Context) => Step[] = (c) => emailPurchase(false).steps(c)) => {
    const { c, x, calls, wallet, fails } = chain();
    Object.assign(c, { b: x, a: { name: "A", address: ITEMS, wallet: { sent: [] as Hex[] }, relay: [] }, gas: true });
    if (purchased !== null) {
      Object.assign(c.chain, { chain: sepolia, readContract: async () => (purchased ? 1n : 0n) });
      wallet.signed.push({ ...signed("ab"), contract: SEPOLIA.marketplace as Hex, usageKey: ZEROS } as never);
      if (broke) fails.push(cancelCall(SIGNER, signed("ab")).slice(2, 10));
    }
    const step = steps(c).find((s) => s.always)!;
    const notes: string[] = [];
    return { run: () => step.run({ note: (text: string) => notes.push(text) } as never), notes, calls };
  };
  it("is taken down once if nobody bought it, and never after a purchase", async () => {
    for (const [purchased, sends] of [[false, 1], [true, 0], [null, 0]] as const) {
      const { run, calls } = closing(purchased);
      await run();
      assert.equal(calls.length, sends);
      if (sends) assert.equal(decodeFunctionData({ abi: CALLS, data: calls[0]!.data }).functionName, "cancelSignature");
    }
  });
  it("leaves no offer of B behind when the email account never accepts it", async () => {
    for (const [accepted, sends] of [[false, 1], [true, 0], [null, 0]] as const) {
      const { run, calls } = closing(accepted, false, (c) => emailAccept.steps(c));
      await run();
      assert.equal(calls.length, sends);
    }
    const { run, notes } = closing(false, true, (c) => emailAccept.steps(c));
    await assert.rejects(run(), /B's offer may still be open/);
    assert.match(notes.join(" "), /My offers and take it down by hand/);
  });
  it("has B's offer accepted only once two blocks have passed since the offer started", async () => {
    const times = [100, 112, 124, 136];
    let newest = 0, waited = 0;
    const getBlock = async ({ blockNumber }: { blockNumber?: bigint } = {}) => {
      const at = Number(blockNumber ?? BigInt(newest));
      return { number: BigInt(at), timestamp: BigInt(times[at]!) };
    };
    const b = { wallet: { signed: [{ contract: SEPOLIA.marketplace, message: { checks: { effective: "113" } } }] } };
    const steps = emailAccept.steps({ gas: true, chain: { getBlock }, b, a: { wallet: {}, page: {} } } as unknown as Context);
    const at = steps.findIndex((s) => s.name === "Two blocks have passed since B's offer started");
    assert.match(steps[at - 1]!.name, /^B offers 1 MANA/);
    assert.match(steps[at + 1]!.name, /^A accepts B's offer/);
    const wait = async <T,>(_what: string, look: () => Promise<T | undefined>) => {
      for (; newest < times.length; newest++, waited++) {
        const found = await look();
        if (found !== undefined) return found;
      }
      throw new Error("Timed out");
    };
    // The block of 124 is the first that takes it, and the one of 136 makes a node one block behind take it too.
    assert.equal(await steps[at]!.run({ wait } as never), "The second one came 23 s after the offer's start time");
    assert.equal(waited, 3);
  });
  it("leaves no rental listing of B behind when the email account never rents it", async () => {
    for (const rented of [false, true]) {
      const { c, x, wallet, counts, calls } = onSepolia();
      Object.assign(c, { b: x, a: { name: "A", address: ITEMS, wallet: { sent: [] as Hex[] }, relay: [] }, gas: true });
      wallet.rentals.push({ what: "to rent out 1", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "0" } as never);
      if (rented) counts.set("1", 1n);
      await emailRent(c).find((s) => s.always)!.run({ note() {} } as never);
      assert.deepEqual(calls.map((r) => r.functionName), rented ? [] : ["bumpAssetIndex"]);
    }
  });
  it("is known to be sold by what the marketplace says, even when nobody has the purchase's hash", async (t) => {
    const trade = { ...asked("ab"), domain: { ...asked("ab").domain, verifyingContract: SEPOLIA.marketplace, salt: `0x${sepolia.id.toString(16).padStart(64, "0")}` } };
    t.mock.method(globalThis, "fetch", async (url: string) => Response.json(String(url).includes("/bids?") ? { data: { results: [] } } : { data: [{ nft: { tokenId: "7", owner: SIGNER } }], total: 1 }));
    for (const sold of [true, false]) {
      const wallet = testnetWallet({ key: KEY, chainId: sepolia.id, allowedTo: [SEPOLIA.marketplace, SEPOLIA_LAND] });
      const sent: string[] = [];
      wallet.sendOwn = async ({ to }) => {
        sent.push(to);
        return ZEROS;
      };
      const b = { name: "B", address: SIGNER, wallet, relay: [] };
      const readContract = async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? SIGNER : functionName === "allowance" ? 10n ** 18n : BigInt(sold);
      const c = { chain: { chain: sepolia, readContract, waitForTransactionReceipt: async () => ({ status: "success" }) }, sites: "https://testnet.example.com", price: "1", gas: true, a: { name: "A", address: ITEMS, wallet: { sent: [] }, relay: [] }, b } as unknown as Context;
      const steps = emailPurchase(false).steps(c);
      await steps[0]!.run({} as never);
      await wallet.request({ method: "eth_signTypedData_v4", params: [SIGNER, JSON.stringify(trade)] });
      await steps.find((s) => s.always)!.run({ note() {} } as never);
      assert.deepEqual(sent, sold ? [] : [SEPOLIA.marketplace]);
    }
  });
  it("is opened only once a node one block behind would sell it too", async () => {
    const context = (starts: unknown[], times: number[], fails = -1) => {
      let newest = 1;
      const getBlock = async ({ blockNumber }: { blockNumber?: bigint } = {}) => {
        const number = blockNumber ?? BigInt(newest);
        if (newest === 4 && number === BigInt(fails)) throw new Error("block not found");
        return { number, timestamp: BigInt(times[Number(number)]!) };
      };
      const b = { wallet: { signed: starts.map((effective) => ({ contract: SEPOLIA.marketplace, message: { checks: { effective } } })) } };
      let tries = 0;
      const wait = async <T,>(_: string, probe: () => Promise<T | undefined>) => {
        for (; newest < times.length; newest++) {
          tries++;
          const found = await probe();
          if (found !== undefined) return found;
        }
        throw new Error("Timed out");
      };
      return { run: () => listingStarted({ chain: { getBlock }, b } as unknown as Context, { wait }), tries: () => tries };
    };
    // Signed at 113: the blocks of 100 and 112 are too early, and the one of 124 is the first that sells it.
    for (const starts of ["113", 113, "124"]) {
      const { run, tries } = context([starts], [88, 100, 112, 124, 136, 148]);
      assert.equal(await run(), 136 - Number(starts));
      assert.equal(tries(), 4);
    }
    await assert.rejects(context(["113"], [88, 100, 112, 124]).run(), /Timed out/);
    // Either read can fail on a node that is behind.
    for (const fails of [3, 4]) {
      const { run, tries } = context(["113"], [88, 100, 112, 124, 136, 148], fails);
      assert.equal(await run(), 148 - 113);
      assert.equal(tries(), 5);
    }
    for (const starts of [[], ["113", "114"], [undefined], ["0"], ["soon"]]) await assert.rejects(context(starts, [88, 200, 212]).run(), /one listing or offer with a start time/);
  });
  it("is bought with a permission of exactly its price, which goes first only if it is missing", async (t) => {
    t.mock.method(globalThis, "fetch", async (url: string) => Response.json(String(url).includes("/bids?") ? { data: { results: [] } } : { data: [{ nft: { tokenId: "7", owner: SIGNER } }], total: 1 }));
    const buys = async (name: RegExp, atStart: bigint, allowed: bigint, sends: number) => {
      const sent: Hex[] = [];
      let pressed = "", now = atStart;
      const any: unknown = new Proxy(() => any, { get: (_, key) => key === "then" ? undefined
        : key === "isVisible" ? async () => true : key === "count" ? async () => 1
        : key === "click" ? async () => { if (pressed === (atStart ? "Buy" : "Authorize and buy")) for (let i = 0; i < sends; i++) sent.push(ZEROS); }
        : key === "url" ? () => `https://testnet.example.com/shop/token/${SEPOLIA_LAND.toLowerCase()}/7`
        : key === "getByRole" ? (_role: string, { name: label }: { name?: unknown } = {}) => { pressed = String(label); return any; } : any });
      const c = { chain: { chain: sepolia, readContract: async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? SIGNER : functionName === "allowance" ? now : 0n }, sites: "https://testnet.example.com", price: "1", gas: true, expected: { mana: 10n ** 19n, lands: [] }, parcels: {},
        a: { name: "A", address: ITEMS, page: any, wallet: { sent, signed: [] }, relay: [] }, b: { name: "B", address: SIGNER, wallet: { sent: [] }, relay: [] } } as unknown as Context;
      const steps = emailPurchase(false).steps(c);
      await steps[0]!.run({} as never);
      now = allowed;
      const step = steps.find((s) => name.test(s.name))!;
      await step.run({ note() {}, shot: async () => {}, screen: async () => {}, wait: async () => { throw new Error("looks for the sale on chain"); } } as never);
    };
    const one = 10n ** 18n;
    for (const left of [0n, one]) {
      await buys(/reviews B's listing/, left, left, 0);
      for (const changed of [one - left, 2n * one]) await assert.rejects(buys(/reviews B's listing/, left, changed, 0), /permission for the marketplace changed since the case started/);
      // The right number of transactions passes the check, and only then is the sale looked for on chain.
      const right = left ? 1 : 2;
      await assert.rejects(buys(/buys B's LAND/, left, left, right), /looks for the sale on chain/);
      for (const sends of [0, right - 1, right + 1]) await assert.rejects(buys(/buys B's LAND/, left, left, sends), /wrong number of transactions/);
    }
    await assert.rejects(buys(/reviews B's listing/, 2n * one, 2n * one, 0), /either no marketplace allowance or exactly 1 MANA/);
  });
  it("is reported when it can't be taken down", async () => {
    const { run, notes } = closing(false, true);
    await assert.rejects(async () => run(), /may still be open/);
    assert.match(notes.join(" "), /take it down by hand/);
  });
});

/** The same wallet on Sepolia, where each registry has its own permission and each LAND a count of its rental listings. */
const onSepolia = () => {
  const mana = new Map<string, bigint>();
  const moves = new Set<string>();
  const counts = new Map<string, bigint>();
  const calls: { to: string; functionName: string; args: unknown[] }[] = [];
  const wallet = {
    address: SIGNER, holds: false, sent: [] as Hex[], signed: [], discounts: [], rentals: [] as { what: string; contract: Hex; tokenId: string; index: string }[],
    sendOwn: async ({ to, data }: { to: string; data: Hex }, chainId: number) => {
      assert.equal(chainId, sepolia.id);
      const { functionName, args } = decodeFunctionData({ abi: to === SEPOLIA_MANA ? erc20Abi : CALLS, data }) as unknown as { functionName: string; args: unknown[] };
      calls.push({ to, functionName, args: [...args] });
      if (functionName === "approve") {
        const [spender, wei] = args as [string, bigint];
        if (wei && mana.get(spender.toLowerCase())) throw new Error("the token takes another amount only from zero");
        mana.set(spender.toLowerCase(), wei);
      }
      if (functionName === "setApprovalForAll") moves[args[1] ? "add" : "delete"](`${to}:${(args[0] as string).toLowerCase()}`);
      if (functionName === "bumpAssetIndex") counts.set(String(args[1]), (counts.get(String(args[1])) ?? 0n) + 1n);
      return `0x${String(calls.length).padStart(64, "0")}` as Hex;
    },
  };
  const testnet = {
    chain: sepolia,
    readContract: async ({ address, functionName, args }: { address: string; functionName: string; args: unknown[] }) => {
      if (functionName === "allowance") return mana.get((args[1] as string).toLowerCase()) ?? 0n;
      if (functionName === "getAssetIndex") return counts.get(String(args[1])) ?? 0n;
      return moves.has(`${address}:${(args[1] as string).toLowerCase()}`);
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
    getTransaction: async () => ({ input: "0x" }),
  };
  const x = { name: "A", address: SIGNER, wallet, relay: [] } as unknown as Person;
  return { mana, moves, counts, calls, wallet, x, c: { chain: testnet, item: { contract: ITEMS, itemId: "0" }, sites: "https://testnet.example.com", a: x, b: {} } as unknown as Context };
};

describe("a wallet's permissions on Sepolia", () => {
  it("restores only the mask approval and the unused bid allowance after interruption", async () => {
    for (const initial of [false, true]) {
      const { c, x, wallet, moves, mana } = onSepolia();
      await permit(c, x, maskPermission, initial);
      const back = await permissionsNow(c, "A", wallet as never, [maskPermission, bidPermission]);
      await permit(c, x, maskPermission, !initial);
      await permitMana(c, x, SEPOLIA.marketplace, 1n);
      await permitMana(c, x, SEPOLIA_RENTALS, 2n);
      assert.deepEqual((await back()).left, []);
      assert.equal(moves.has(`${SEPOLIA_MASKS}:${SEPOLIA.marketplace}`), initial);
      assert.equal(mana.get(SEPOLIA.marketplace), 0n);
      assert.equal(mana.get(SEPOLIA_RENTALS), 2n);
    }
  });
  it("are of each registry apart, and go back one by one", async () => {
    const { c, x, moves, calls, wallet } = onSepolia();
    await permit(c, x, { what: "items", for: SEPOLIA_RENTALS, of: SEPOLIA_LAND }, true);
    const back = await permissionsNow(c, "A", wallet as never);
    await permit(c, x, { what: "items", for: SEPOLIA.marketplace, of: SEPOLIA_LAND }, true);
    await permit(c, x, { what: "items", for: SEPOLIA.marketplace, of: SEPOLIA_ESTATES }, true);
    assert.deepEqual(await back(), { said: "A's permissions: 2 put back", left: [] });
    assert.deepEqual([...moves], [`${SEPOLIA_LAND}:${SEPOLIA_RENTALS}`]);
    assert.ok(calls.every((r) => [SEPOLIA_LAND, SEPOLIA_ESTATES].includes(r.to as never)), "never the run's own collection, which is on Amoy");
  });
  it("are left as a list says, in every registry", async () => {
    const { c, x, moves } = onSepolia();
    for (const registry of [SEPOLIA_LAND, SEPOLIA_ESTATES, SEPOLIA_NAMES]) await permit(c, x, { what: "items", for: SEPOLIA_RENTALS, of: registry }, true);
    await permitOnly(c, x, [{ what: "items", for: SEPOLIA_RENTALS, of: SEPOLIA_LAND }]);
    assert.deepEqual([...moves], [`${SEPOLIA_LAND}:${SEPOLIA_RENTALS}`]);
  });
  it("take another amount of MANA only from none, as that token does", async () => {
    const { c, x, mana, calls } = onSepolia();
    await permitMana(c, x, SEPOLIA.marketplace, 5n);
    await permitMana(c, x, SEPOLIA.marketplace, 9n);
    assert.equal(mana.get(SEPOLIA.marketplace.toLowerCase()), 9n);
    await permit(c, x, { what: "MANA", for: SEPOLIA.marketplace }, false);
    assert.deepEqual(calls.map((r) => r.args[1]), [5n, 0n, 9n, 0n]);
  });
  it("are neither on nor off with MANA allowed up to an amount, so a use case that starts from either sets it", async () => {
    const { c, x, mana } = onSepolia();
    const market = { what: "MANA", for: SEPOLIA.marketplace } as const;
    const seen = async () => [await isSet(c, x, market, true), await isSet(c, x, market, false), await permissionsOf(c, x)];
    await permitMana(c, x, SEPOLIA.marketplace, 5n);
    assert.deepEqual(await seen(), [false, false, [{ ...market, partly: true }]]);
    assert.deepEqual([await permit(c, x, market, true), mana.get(SEPOLIA.marketplace.toLowerCase()), await seen()], [true, maxUint256, [true, false, [market]]]);
    // One with no limit stays on as it is spent, on a token that counts it down.
    mana.set(SEPOLIA.marketplace.toLowerCase(), maxUint256 - 5n);
    assert.deepEqual([await permit(c, x, market, true), await permit(c, x, market, false), await seen()], [false, true, [false, true, []]]);
  });
});

describe("the permissions of a run on Sepolia", () => {
  it("leave out the masks: it never reads or puts back one that was on", async () => {
    const [read, sent]: [string[], object[]] = [[], []];
    let on = true;
    const chain = { chain: sepolia, readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
      read.push(address.toLowerCase());
      return functionName === "allowance" ? 0n : address.toLowerCase() === SEPOLIA_MASKS && on;
    } };
    const wallet = { address: SIGNER, sendOwn: async (tx: object) => void sent.push(tx) };
    const back = await permissionsNow({ chain, item: { contract: ITEMS, itemId: "0" } } as never, "A", wallet as never);
    // Someone turns it off while the run goes.
    on = false;
    assert.deepEqual(await back(), { said: "A's permissions: none to put back", left: [] });
    assert.deepEqual([read.includes(SEPOLIA_LAND.toLowerCase()), read.includes(SEPOLIA_MASKS), sent], [true, false, []]);
  });
});

it("an accepted offer doesn't start from a partial MANA allowance of B, and sends nothing", async () => {
  for (const allowed of [0n, 1n, maxUint256]) {
    const { c, x, mana, calls } = onSepolia();
    Object.assign(c, { gas: true, b: x });
    mana.set(SEPOLIA.marketplace.toLowerCase(), allowed);
    const step = emailAccept.steps(c).find((s) => /marketplace spend its MANA/.test(s.name))!;
    const run = step.run({} as never);
    if (allowed === 1n) await assert.rejects(run, /no marketplace allowance or an unlimited one/); else await run;
    assert.equal(calls.length, allowed ? 0 : 1);
  }
});

describe("cancelLeftOpen, with a rental", () => {
  for (const behind of [false, true]) it("reads the count once the node has the block of the rent" + (behind ? ", even if it can't show the transaction" : ""), async () => {
    const { c, x, wallet, calls } = onSepolia();
    let newest = 8n;
    const asked: (bigint | undefined)[] = [];
    Object.assign(c.b, { wallet: { sent: [ZEROS] }, relay: [] });
    Object.assign(c.chain, {
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 9n }), getBlockNumber: async () => newest++,
      ...(behind && { getTransaction: async () => { throw new Error("not found"); } }),
      readContract: async ({ blockNumber }: { blockNumber?: bigint }) => (asked.push(blockNumber), blockNumber && blockNumber >= 9n ? 1n : 0n),
    });
    wallet.rentals.push({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "0" });
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: [] });
    assert.deepEqual([asked, calls.length], [[9n], 0]);
  });
  it("waits for a rent already sent before it reads the count, and then sends nothing", async () => {
    for (const mined of [true, false]) {
      const { c, x, wallet, counts, calls } = onSepolia();
      Object.assign(c.b, { wallet: { sent: [ZEROS] }, relay: [] });
      Object.assign(c.chain, { waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (hash === ZEROS && !mined) throw new Error("Timed out");
        if (hash === ZEROS) counts.set("1", 1n);
        return { status: "success" };
      } });
      wallet.rentals.push({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "0" });
      assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: mined ? 0 : 1, left: [] });
      assert.equal(calls.length, mined ? 0 : 1);
    }
  });
  it("takes down once what is still open for each LAND, and nothing that already ended", async () => {
    const { c, x, wallet, counts, calls } = onSepolia();
    const listing = (tokenId: string, index = "0") => ({ what: `to rent out ${tokenId}`, contract: SEPOLIA_LAND as Hex, tokenId, index });
    counts.set("2", 1n);
    wallet.rentals.push(listing("1"), listing("1"), listing("2"));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
    assert.deepEqual(calls.map((r) => [r.to, r.functionName, r.args[1]]), [[SEPOLIA_RENTALS, "bumpAssetIndex", 1n]]);
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: [] });
  });
  it("tells of one signed for a later count, and takes down what opens as it goes", async () => {
    const { c, x, wallet, counts, calls } = onSepolia();
    const listing = (index: string) => ({ what: `to rent it at ${index}`, contract: SEPOLIA_LAND as Hex, tokenId: "1", index });
    counts.set("1", 3n);
    wallet.rentals.push(listing("6"), listing("4"), listing("3"));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 2, left: ["what A was asked to rent it at 6 may still be open: it opens when the count of its LAND, now 5, gets to 6"] });
    assert.equal(calls.length, 2);
  });
  it("counts the last listing of a LAND, not one it took down before", async () => {
    const { c, x, wallet, counts, calls } = onSepolia();
    counts.set("1", 1n);
    wallet.rentals.push({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "0" }, { what: "to rent it again", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "1" });
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 1, left: [] });
    assert.equal(calls.length, 1);
  });
  it("takes down both when the first one never was, and the second one was signed for the next count", async () => {
    const { c, x, wallet, calls } = onSepolia();
    wallet.rentals.push(...["0", "1"].map((index) => ({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index })));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 2, left: [] });
    assert.equal(calls.length, 2);
  });
  it("takes down the second one too when the node it reads is behind", async () => {
    const { c, x, wallet, calls } = onSepolia();
    Object.assign(c.chain, { readContract: async () => 0n });
    wallet.rentals.push(...["0", "1", "1"].map((index) => ({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index })));
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 2, left: [] });
    assert.equal(calls.length, 2);
  });
  it("names one that it can't take down", async () => {
    const { c, x, wallet } = onSepolia();
    wallet.rentals.push({ what: "to rent it", contract: SEPOLIA_LAND as Hex, tokenId: "1", index: "0" });
    wallet.sendOwn = async () => { throw new Error("no funds for gas"); };
    assert.deepEqual(await cancelLeftOpen(c, x), { cancelled: 0, left: ["what A was asked to rent it may still be open: no funds for gas"] });
  });
});

describe("givenBack", () => {
  const [A, B, OTHER] = ["a1", "b2", "c3"].map((x) => `0x${x.repeat(20)}` as Hex) as [Hex, Hex, Hex];
  const token = { contract: SEPOLIA_ESTATES, tokenId: "7" };
  type Sent = { hash: string; block?: number; reverts?: true };
  /** `owners`: from each block on. `a` and `b`: what each sent, with no block when it isn't mined. `lost`: how many of B's have no
   * hash. `back`: whether what the cleanup sends changes the owner. */
  const asks = async ({ owners, a = [], b = [], lost = 0, back = true }: { owners: Record<number, Hex>; a?: Sent[]; b?: Sent[]; lost?: number; back?: boolean }) => {
    const moves: string[] = [];
    const at: Record<number, Hex> = { ...owners };
    let head = 9;
    const person = (name: string, address: Hex, sent: Sent[], gone: number) => ({
      name, address, relayed: [],
      wallet: { sent: sent.map((x) => x.hash), lost: gone, wanted: [], sendOwn: async ({ to }: { to: string }) => {
        moves.push(`${name} to ${to}`);
        if (back) at[12] = A;
        return "0xback";
      } },
    }) as unknown as Person;
    const c = { chain: {
      chain: sepolia,
      waitForTransactionReceipt: async ({ hash }: { hash: string }) => {
        const one = hash === "0xback" ? { hash, block: 12 } : [...a, ...b].find((x) => x.hash === hash)!;
        if (!one.block) throw new Error("Timed out");
        return { status: "reverts" in one ? "reverted" : "success", blockNumber: BigInt(one.block) };
      },
      // A node that is behind, and catches up.
      getBlockNumber: async () => BigInt(head++),
      readContract: async ({ blockNumber }: { blockNumber: bigint }) => at[Math.max(...Object.keys(at).map(Number).filter((n) => n <= Number(blockNumber)))]!,
    } } as unknown as Context;
    const s = { wait: async <T,>(what: string, read: () => Promise<T | undefined>) => {
      for (let n = 0; n < 9; n++) {
        const got = await read();
        if (got !== undefined) return got;
      }
      throw new Error(`gave up on ${what}`);
    } } as unknown as Parameters<typeof givenBack>[1];
    const said = await givenBack(c, s, person("A", A, a, 0), person("B", B, b, lost), token).catch((e: Error) => `fails: ${e.message}`);
    return [said, moves.length];
  };
  const out = { hash: "0xout", block: 11 };
  it("sends it back when the other one has it, and sees it with its owner", async () => {
    assert.deepEqual(await asks({ owners: { 0: A, 11: B }, a: [out] }), ["B had it, and gave it back", 1]);
    // Its own return failed for sure.
    assert.deepEqual(await asks({ owners: { 0: A, 5: B }, a: [{ ...out, block: 5 }], b: [{ hash: "0xhome", block: 8, reverts: true }] }), ["B had it, and gave it back", 1]);
  });
  it("sends nothing when it is back, or never left", async () => {
    assert.deepEqual(await asks({ owners: { 0: A } }), ["A has it", 0]);
    assert.deepEqual(await asks({ owners: { 0: A, 5: B, 7: A }, a: [{ ...out, block: 5 }], b: [{ hash: "0xhome", block: 7 }] }), ["A has it", 0]);
    // Its return got there while its receipt didn't.
    assert.deepEqual(await asks({ owners: { 0: A, 5: B, 9: A }, a: [{ ...out, block: 5 }], b: [{ hash: "0xhome" }] }), ["A has it", 0]);
  });
  it("sends no second return while the first may still get there, and fails", async () => {
    for (const first of [{ b: [{ hash: "0xhome" }] }, { lost: 1 }]) {
      const [said, sent] = await asks({ owners: { 0: A, 5: B }, a: [{ ...out, block: 5 }], ...first });
      assert.match(String(said), /^fails: B has it, and nobody knows what became of something that it sent.*nothing else is sent$/);
      assert.equal(sent, 0);
    }
  });
  it("fails when it may still leave, when neither has it, and when the return doesn't show", async () => {
    assert.match(String((await asks({ owners: { 0: A }, a: [{ hash: "0xout" }] }))[0]), /^fails: A has it, .*it may still move$/);
    assert.deepEqual(await asks({ owners: { 0: OTHER } }), ["fails: neither A nor B has it", 0]);
    assert.deepEqual(await asks({ owners: { 0: B }, back: false }), ["fails: gave up on ownerOf to be A, after B sent it back", 1]);
  });
});
