import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, erc20Abi, maxUint256, verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { polygonAmoy, sepolia } from "viem/chains";
import { CALLS } from "./asked.mts";
import { AMOY_MANA, AMOY_OLD_BIDS, SEPOLIA_ESTATES, SEPOLIA_LAND, SEPOLIA_MANA, SEPOLIA_NAMES, SEPOLIA_RENTALS } from "./contracts.mts";
import { cancelCall, cancelLeftOpen, givenBack, isSet, lendMana, manaBack, permissionsNow, permissionsOf, permit, permitMana, permitOnly, putBack, type Lent } from "./direct.mts";
import { SEPOLIA } from "./places.mts";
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
    address: SIGNER, holds, wanted: [], lost: 0, sent: [] as Hex[], signed: [] as ReturnType<typeof signed>[], rentals: [] as { what: string; contract: Hex; tokenId: string; index: string }[],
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
      return { status: "success", transactionHash: hash };
    },
    getTransaction: async ({ hash }: { hash: Hex }) => ({ input: calls[Number(BigInt(hash)) - 1]!.data }),
  };
  const late = `0x${"f".repeat(64)}`;
  const x = { name: "A", address: wallet.address, wallet, relayed: [] as Promise<Hex | null>[] } as unknown as Person;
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
    const { c, x, on, late, wallet, calls } = chain();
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
    on.set(STORE, 700n);
    const sentSoFar = calls.length;
    const isnt = "A's permission for the Collection Store to spend its MANA isn't as it was, and nothing else is sent";
    assert.deepEqual((await after(late as Hex))[0]!.left, ["A's permissions may not stay as they were: a transaction of the batch may still be mined", isnt]);
    assert.deepEqual((await after(slow, null, late as Hex))[0]!.left, ["A's permissions may not stay as they were: 2 transactions of the batch may still be mined", isnt]);
    assert.equal(calls.length, sentSoFar);
    assert.equal(x.name, "A");
  });
  it("are read once the node has got to what the batch sent, and may be wrong when it never does", async (t) => {
    const { c, on, calls, wallet } = chain();
    const back = await permissionsNow(c, "A", wallet as never);
    // Mined at block 9. A node at an earlier one still tells of the wallet as it was.
    on.set(STORE, 900n);
    let head = 8n;
    Object.assign(c.chain, {
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 9n }),
      getBlockNumber: async () => head++,
      readContract: async ({ functionName, args, blockNumber }: { functionName: string; args: string[]; blockNumber?: bigint }) => (functionName === "allowance" ? ((blockNumber ?? 8n) >= 9n && on.get(args[1]!.toLowerCase())) || 0n : false),
    });
    const told: { said: string; left: string[] }[] = [];
    const sent = [`0x${"5".repeat(64)}` as Hex];
    await putBack([{ chain: c.chain, sent, back }], (b) => void told.push(b));
    assert.deepEqual([told, calls.length], [[{ said: "A's permissions: 1 put back", left: [] }], 1]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    Object.assign(c.chain, { getBlockNumber: async () => 8n });
    const late = putBack([{ chain: c.chain, sent, back }], (b) => void told.push(b));
    for (let n = 0; n < 40; n++) {
      await new Promise((done) => setImmediate(done));
      t.mock.timers.tick(1000);
    }
    await late;
    assert.deepEqual(told[1]!.left, ["A's permissions may not be as they were: the node didn't get to block 9"]);
  });
  it("of each wallet wait for what both sent on that chain, all at the same time, and on no other", async () => {
    const steps: string[] = [];
    const on = (name: string) => ({ waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => (steps.push(`${name} waits`), await new Promise((done) => setTimeout(done, 5)), steps.push(`${name} is mined`), { blockNumber: BigInt(hash) }) }) as never;
    const wallet = (name: string, chain: never, sent: (Hex | null)[]) => ({ sent, chain, back: async (late: number, last: bigint) => (steps.push(`${name} goes back`), { said: `${name}: ${late} at ${last}`, left: [] }) });
    const [amoy, sepolia] = [on("Amoy"), on("Sepolia")];
    const told: string[] = [];
    await putBack([wallet("A", amoy, ["0x0b"]), wallet("B", amoy, ["0x0a", null]), wallet("A there", sepolia, ["0x63"])], ({ said }) => void told.push(said));
    assert.deepEqual(told, ["A: 1 at 11", "B: 1 at 11", "A there: 0 at 99"]);
    assert.deepEqual(steps.slice(0, 6), ["Amoy waits", "Amoy waits", "Sepolia waits", "Amoy is mined", "Amoy is mined", "Sepolia is mined"]);
  });
  it("aren't given again once nobody knows what became of the first one, by either wallet", async () => {
    const { c, x, on, calls, late, wallet } = chain();
    const [back, other] = [await permissionsNow(c, "A", wallet as never), await permissionsNow(c, "B", wallet as never)];
    await permit(c, x, { what: "MANA", for: MARKETPLACE }, true);
    await permit(c, x, { what: "MANA", for: STORE }, true);
    const send = wallet.sendOwn;
    wallet.sendOwn = async (tx) => {
      const were = new Map(on);
      await send(tx);
      for (const [k, v] of were) on.set(k, v);
      return late as Hex;
    };
    const told: string[][] = [];
    await putBack([back, other].map((b) => ({ chain: c.chain, sent: [], back: b })), ({ left }) => void told.push(left));
    assert.deepEqual([calls.length, told.map((t) => t.length)], [3, [2, 3]]);
    assert.match(told[1]![0]!, /a transaction of the batch may still be mined/);
  });
  it("of the one who allowed it are read after the other one used it up", async (t) => {
    // B allowed exactly 1 before the batch, allowed it again at block 10, and A's own transaction spent it at block 11.
    const { c, calls, wallet } = chain();
    const [mine, spent] = [`0x${"a".repeat(64)}`, `0x${"b".repeat(64)}`] as [Hex, Hex];
    let head = 10n;
    Object.assign(c.chain, {
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ status: "success", transactionHash: hash, blockNumber: hash === mine ? 10n : hash === spent ? 11n : 12n }),
      getBlockNumber: async () => head,
      readContract: async ({ functionName, args, blockNumber }: { functionName: string; args: string[]; blockNumber?: bigint }) => (functionName === "allowance" ? (args[1]!.toLowerCase() === AMOY_OLD_BIDS && (blockNumber ?? head) < 11n ? 1n : 0n) : false),
    });
    const back = await permissionsNow(c, "B", wallet as never);
    const nobody = async () => ({ said: "", left: [] });
    const goesBack = async () => {
      const told: string[][] = [];
      let over = false;
      const all = putBack([{ chain: c.chain, sent: [spent], back: nobody }, { chain: c.chain, sent: [mine], back }], ({ left }) => void told.push(left)).then(() => (over = true));
      for (let n = 0; n < 60 && !over; n++) {
        await new Promise((done) => setImmediate(done));
        t.mock.timers.tick(1000);
        if (n === 3 && catchesUp) head = 11n;
      }
      await all;
      return told[1];
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let catchesUp = false;
    assert.deepEqual([await goesBack(), calls.length], [["B's permissions may not be as they were: the node didn't get to block 11"], 0]);
    catchesUp = true;
    assert.deepEqual([await goesBack(), calls.length], [[], 1]);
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
  it("leaves one that the relay took or cancelled for its wallet", async () => {
    const { c, x, calls, wallet } = chain();
    wallet.signed.push(signed("ab"));
    calls.push({ to: MARKETPLACE, data: cancelCall(SIGNER, signed("ab")) });
    x.relayed.push(Promise.resolve(`0x${"1".padStart(64, "0")}` as Hex));
    assert.deepEqual([await cancelLeftOpen(c, x), calls.length], [{ cancelled: 0, left: [] }, 1]);
  });
  it("sends nothing while something of the run may still be mined, its own cancelling or another's purchase, and names all that may be open", async () => {
    for (const pending of ["its page's", "the other one's", "the relay's", "one with no hash"]) {
      const { c, x, calls, late, wallet } = chain();
      const [closed, open] = [signed("ab"), signed("cd")];
      await wallet.sendOwn({ to: MARKETPLACE, data: cancelCall(SIGNER, closed) });
      wallet.signed.push(closed, open);
      if (pending === "its page's") wallet.sent.push(late as Hex);
      if (pending === "the other one's") Object.assign(c.b, { wallet: { sent: [late], wanted: [], lost: 0 }, relayed: [] });
      if (pending === "the relay's") x.relayed.push(Promise.resolve(late as Hex));
      if (pending === "one with no hash") wallet.lost = 1;
      assert.deepEqual([await cancelLeftOpen(c, x), calls.length], [{ cancelled: 0, left: ["what A was asked to sign cd may still be open: nobody knows what became of something that was sent, so nothing else is sent"] }, 1], pending);
    }
  });
  it("sends no other once nobody knows what became of one of its own", async () => {
    const { c, x, calls, late, wallet } = chain();
    wallet.signed.push(signed("ab"), signed("cd"));
    const send = wallet.sendOwn;
    wallet.sendOwn = async (tx) => (await send(tx), late as Hex);
    const { cancelled, left } = await cancelLeftOpen(c, x);
    assert.deepEqual([cancelled, left.length, calls.length], [0, 2, 1]);
    assert.match(left[1]!, /sign cd may still be open: nobody knows what became of/);
  });
  it("sends nothing when it can't tell what the run's transactions did", async () => {
    const { c, x, calls, wallet } = chain();
    await wallet.sendOwn({ to: MARKETPLACE, data: cancelCall(SIGNER, signed("ab")) });
    wallet.signed.push(signed("ab"));
    Object.assign(c.chain, { getTransaction: async () => { throw new Error("no answer"); } });
    const { left } = await cancelLeftOpen(c, x);
    assert.deepEqual([left.length, calls.length], [1, 1]);
  });
});

/** The same wallet on Sepolia, where each registry has its own permission and each LAND a count of its rental listings. */
const onSepolia = () => {
  const mana = new Map<string, bigint>();
  const moves = new Set<string>();
  const counts = new Map<string, bigint>();
  const calls: { to: string; functionName: string; args: unknown[] }[] = [];
  const wallet = {
    wanted: [], lost: 0,
    address: SIGNER, holds: false, sent: [] as Hex[], signed: [], rentals: [] as { what: string; contract: Hex; tokenId: string; index: string }[],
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
  const x = { name: "A", address: SIGNER, wallet, relay: [], relayed: [] } as unknown as Person;
  return { mana, moves, counts, calls, wallet, x, c: { chain: testnet, item: { contract: ITEMS, itemId: "0" }, sites: "https://testnet.example.com", a: x, b: {} } as unknown as Context };
};

describe("a wallet's permissions on Sepolia", () => {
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

describe("cancelLeftOpen, with a rental", () => {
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
    for (const first of [{ b: [{ hash: "0xhome" }] }, { lost: 1 }, { a: [{ ...out, block: 5 }, { hash: "0xagain" }] }]) {
      const [said, sent] = await asks({ owners: { 0: A, 5: B }, a: [{ ...out, block: 5 }], ...first });
      assert.match(String(said), /^fails: B has it, and nobody knows what became of something that was sent, so nothing else is sent/);
      assert.equal(sent, 0);
    }
  });
  it("fails when it may still leave, when neither has it, and when the return doesn't show", async () => {
    assert.match(String((await asks({ owners: { 0: A }, a: [{ hash: "0xout" }] }))[0]), /^fails: A has it, .*it may still move$/);
    assert.deepEqual(await asks({ owners: { 0: OTHER } }), ["fails: neither A nor B has it", 0]);
    assert.deepEqual(await asks({ owners: { 0: B }, back: false }), ["fails: gave up on ownerOf to be A, after B sent it back", 1]);
  });
});

describe("manaBack", () => {
  const OTHER = `0x${"c3".repeat(20)}` as Hex;
  /** A sends B 9 wei of its MANA. `ends`: how that one ends. */
  const lends = async (ends: "mined" | "late" | "reverted" | "refused" | "never" | "no hash" | "another") => {
    const { c, x, calls, wallet } = chain();
    const other = { ...x, name: "B", address: OTHER } as Person;
    const lent: Lent = { wei: 9n };
    const send = wallet.sendOwn;
    let known = ends !== "late" && ends !== "never";
    const logs = (wei: bigint) => [{ address: AMOY_MANA, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: SIGNER, to: OTHER } }), data: encodeAbiParameters([{ type: "uint256" }], [wei]) }];
    wallet.sendOwn = async (tx) => {
      if (ends === "refused") throw new Error("the gas can't be told: it would revert");
      const hash = await send(tx);
      wallet.sent.push(hash);
      return hash;
    };
    Object.assign(c.chain, {
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (!known) throw new Error("Timed out");
        return { status: ends === "reverted" ? "reverted" : "success", transactionHash: hash, blockNumber: 5n, logs: ends === "reverted" ? [] : logs(ends === "another" ? 1n : 9n) };
      },
      // Whatever it holds now, another debit or a node that is behind: it is no reason to pay.
      readContract: async () => 0n,
    });
    await lendMana(c, x, lent, OTHER).catch(() => {});
    if (ends === "late") known = true;
    if (ends === "no hash") Object.assign(wallet, { lost: 1 });
    const before = calls.length;
    const said = await manaBack(c, x, other, lent).catch((e: Error) => `fails: ${e.message}`);
    return [said, calls.slice(before).map((r) => [r.to, decodeFunctionData({ abi: erc20Abi, data: r.data }).args])];
  };
  const back = ["B gave it back", [[AMOY_MANA, [SIGNER, 9n]]]];
  it("gives back what was sent, and no more, whatever else moved its MANA", async () => {
    assert.deepEqual(await lends("mined"), back);
    assert.deepEqual(await lends("late"), back);
  });
  it("gives nothing for one that never went out, that failed, or that moved something else", async () => {
    for (const ends of ["refused", "reverted", "another"] as const) assert.deepEqual(await lends(ends), ["A sent nothing, so B owes nothing", []], ends);
  });
  it("sends nothing while nobody knows what became of it", async () => {
    for (const ends of ["never", "no hash"] as const) {
      const [said, sent] = await lends(ends);
      assert.match(String(said), /^fails: .*nothing else is sent$/);
      assert.deepEqual(sent, [], ends);
    }
  });
});
