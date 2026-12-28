// The testnet wallet: what it signs, what it sends and, above all, what it refuses. No network: the
// chain RPC is a recorded fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { custom, keccak256, parseGwei, parseTransaction, recoverMessageAddress, recoverTypedDataAddress, stringToHex, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import type { Asked } from "./asked.mts";
import { answer, keyFrom, testnetWallet, WalletRefusal } from "./wallet.mts";

// A fresh key per run that only ever signs here.
const KEY = generatePrivateKey();

function fakeRpc() {
  const calls: Array<{ chainId: number; method: string; params: unknown }> = [];
  const transport = (chainId: number) =>
    custom({
      async request({ method, params }: { method: string; params?: unknown }) {
        calls.push({ chainId, method, params });
        switch (method) {
          case "eth_chainId":
            return `0x${chainId.toString(16)}`;
          case "eth_getTransactionCount":
            return "0x3";
          case "eth_estimateGas":
            return "0x5208";
          case "eth_gasPrice":
          case "eth_maxPriorityFeePerGas":
            return "0x3b9aca00";
          case "eth_getBlockByNumber":
            return { baseFeePerGas: "0x3b9aca00", number: "0x10" };
          case "eth_sendRawTransaction":
            return keccak256((params as [Hex])[0]);
          case "eth_getBalance":
            return "0xde0b6b3a7640000";
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    });
  return { calls, transport };
}

// The Shop's own domains carry the chain as a bytes32 salt (market/lib/trades.ts, market/lib/metaTx.ts).
const salt = (chainId: number) => `0x${chainId.toString(16).padStart(64, "0")}`;

const typed = (chain: number | { salt?: number; chainId?: number }) =>
  JSON.stringify({
    domain: {
      name: "DecentralandMarketplace",
      version: "1.0.0",
      verifyingContract: "0x0000000000000000000000000000000000000001",
      ...(typeof chain === "number" ? { chainId: chain } : { ...(chain.chainId != null && { chainId: chain.chainId }), ...(chain.salt != null && { salt: salt(chain.salt) }) }),
    },
    types: { EIP712Domain: [{ name: "name", type: "string" }], Trade: [{ name: "salt", type: "bytes32" }] },
    primaryType: "Trade",
    message: { salt: `0x${"11".repeat(32)}` },
  });

describe("testnetWallet", () => {
  it("starts on Amoy and refuses to be built for mainnet or Polygon", () => {
    const { transport } = fakeRpc();
    assert.equal(testnetWallet({ key: KEY, transport }).chainId(), 80002);
    assert.throws(() => testnetWallet({ key: KEY, chainId: 1, transport }), WalletRefusal);
    assert.throws(() => testnetWallet({ key: KEY, chainId: 137, transport }), WalletRefusal);
  });

  it("switches between the two testnets, tells the page, and refuses a switch to mainnet", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    const told: number[] = [];
    w.onChainChanged = (id) => told.push(id);
    await w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    assert.equal(await w.request({ method: "eth_chainId" }), "0xaa36a7");
    await assert.rejects(w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x89" }] }), WalletRefusal);
    assert.equal(w.chainId(), 11155111);
    assert.deepEqual(told, [11155111]);
  });

  it("signs a message and testnet typed data that recover to its address", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    const message = "0x68656c6c6f" as Hex;
    const sig = (await w.request({ method: "personal_sign", params: [message, w.address] })) as Hex;
    assert.equal(await recoverMessageAddress({ message: { raw: message }, signature: sig }), w.address);
    const data = JSON.parse(typed(80002));
    const { EIP712Domain: _d, ...types } = data.types;
    const tsig = (await w.request({ method: "eth_signTypedData_v4", params: [w.address, typed(80002)] })) as Hex;
    assert.equal(await recoverTypedDataAddress({ ...data, types, signature: tsig }), w.address);
  });

  it("names its account only once connected, whichever way it is asked, and asks a person once", async () => {
    for (const method of ["eth_requestAccounts", "wallet_requestPermissions"]) {
      const w = testnetWallet({ key: KEY, transport: fakeRpc().transport });
      const asked: string[] = [];
      w.onAsked = async (what) => void asked.push(what);
      assert.deepEqual([await w.request({ method: "eth_accounts" }), await w.request({ method: "wallet_getPermissions" })], [[], []]);
      await w.request({ method });
      await w.request({ method: "eth_requestAccounts" });
      assert.deepEqual(await w.request({ method: "eth_accounts" }), [w.address]);
      assert.deepEqual(asked, ["to connect to the site"]);
    }
  });

  it("says what it is asked before it answers, and nothing of what it refuses", async () => {
    const w = testnetWallet({ key: KEY, transport: fakeRpc().transport, allowedTo: [] });
    const asked: string[] = [];
    let answered = false;
    w.onAsked = async (what) => void asked.push(`${what}${answered ? ", late" : ""}`);
    const login = stringToHex("Decentraland Login\nEphemeral address: 0x01");
    await w.request({ method: "personal_sign", params: [login, w.address] }).then(() => (answered = true));
    answered = false;
    await w.request({ method: "eth_signTypedData_v4", params: [w.address, typed({ salt: 80002 })] });
    await assert.rejects(w.request({ method: "eth_signTypedData_v4", params: [w.address, typed({ salt: 137 })] }), WalletRefusal);
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: `0x${"ab".repeat(20)}` }] }), WalletRefusal);
    assert.deepEqual(asked, ["to sign “Decentraland Login”", "to sign a Trade for DecentralandMarketplace"]);
  });

  it("signs a testnet salt domain, the shape of the Shop's trades and meta transactions", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    const data = JSON.parse(typed({ salt: 80002 }));
    const { EIP712Domain: _d, ...types } = data.types;
    const sig = (await w.request({ method: "eth_signTypedData_v4", params: [w.address, typed({ salt: 80002 })] })) as Hex;
    assert.equal(await recoverTypedDataAddress({ ...data, types, signature: sig }), w.address);
  });

  it("refuses a salt domain for Polygon, a domain that names no chain, and a chainId and salt that disagree", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    for (const domain of [{ salt: 137 }, { salt: 1 }, {}, { chainId: 80002, salt: 137 }, { chainId: 80002, salt: 11155111 }]) {
      await assert.rejects(w.request({ method: "eth_signTypedData_v4", params: [w.address, typed(domain)] }), WalletRefusal, JSON.stringify(domain));
    }
  });

  it("refuses a chainId that is not a number, which viem would leave out of the signed domain", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    for (const chainId of ["80002", "0x13882"]) {
      const json = typed(80002).replace('"chainId":80002', `"chainId":${JSON.stringify(chainId)}`);
      assert.ok(json.includes(JSON.stringify(chainId)));
      await assert.rejects(w.request({ method: "eth_signTypedData_v4", params: [w.address, json] }), WalletRefusal, chainId);
    }
  });

  it("sends only to the contracts it is allowed, when given a list", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport, allowedTo: ["0x00000000000000000000000000000000000000AA"] });
    await w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x00000000000000000000000000000000000000aa", data: "0x" }] });
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", data: "0x" }] }), WalletRefusal);
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, data: "0x60" }] }), WalletRefusal);
    assert.equal(calls.filter((c) => c.method === "eth_sendRawTransaction").length, 1);
  });

  it("offers at least the tip Amoy takes", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    await w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x00000000000000000000000000000000000000aa", data: "0x" }] });
    const [raw] = calls.find((c) => c.method === "eth_sendRawTransaction")!.params as [Hex];
    assert.ok(parseTransaction(raw).maxPriorityFeePerGas! >= parseGwei("30"));
  });

  it("refuses typed data for a mainnet domain, and acting for another address", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    await assert.rejects(w.request({ method: "eth_signTypedData_v4", params: [w.address, typed(137)] }), WalletRefusal);
    await assert.rejects(w.request({ method: "personal_sign", params: ["0x00", "0x000000000000000000000000000000000000dEaD"] }), WalletRefusal);
    await assert.rejects(w.request({ method: "eth_sign", params: [w.address, "0x00"] }), WalletRefusal);
  });

  it("signs a transaction locally for the current testnet and broadcasts it there", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    const hash = await w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", value: "0x1", data: "0x" }] });
    const raw = calls.find((c) => c.method === "eth_sendRawTransaction")!;
    assert.equal(raw.chainId, 80002);
    const tx = parseTransaction((raw.params as [Hex])[0]);
    assert.equal(tx.chainId, 80002);
    assert.deepEqual(w.sent, [hash]);
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", chainId: "0x1" }] }), WalletRefusal);
    // Another testnet than the current one: refused rather than broadcast on Amoy.
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", chainId: "0xaa36a7" }] }), WalletRefusal);
    assert.equal(calls.filter((c) => c.method === "eth_sendRawTransaction").length, 1);
  });

  const meta = JSON.stringify({ domain: { name: "Any", version: "1", verifyingContract: "0x0000000000000000000000000000000000000001", salt: salt(80002) }, types: { EIP712Domain: [{ name: "name", type: "string" }], MetaTransaction: [{ name: "nonce", type: "uint256" }] }, primaryType: "MetaTransaction", message: { nonce: "0" } });
  const login = stringToHex("Decentraland Login\nEphemeral address: any");
  it("holds back whatever could cost gas, and still signs in", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport, holds: true });
    await wallet.request({ method: "personal_sign", params: [login, wallet.address] });
    assert.equal(wallet.held, undefined);
    for (const req of [
      { method: "eth_signTypedData_v4", params: [wallet.address, typed(80002)] },
      { method: "eth_signTypedData_v4", params: [wallet.address, meta] },
      { method: "eth_sendTransaction", params: [{ from: wallet.address, to: "0x0000000000000000000000000000000000000001" }] },
      { method: "personal_sign", params: [stringToHex("Anything else"), wallet.address] },
    ]) await assert.rejects(wallet.request(req), (e: WalletRefusal) => e.code === 4001 && e.message === "User rejected the request.", req.method);
    assert.deepEqual([wallet.sent, wallet.bound, calls], [[], [], []]);
    assert.equal((wallet.held as Asked | undefined)?.what, "to sign a Trade for DecentralandMarketplace");
    assert.equal(wallet.asked.length, 5);
  });
  it("signs a call for the relay while the relay is a stand-in, and nothing else", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds: true });
    wallet.standIn = { signed: [], got: [] };
    assert.match((await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] })) as string, /^0x[0-9a-f]{130}$/);
    const sends = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    await sends.request({ method: "eth_signTypedData_v4", params: [sends.address, meta] });
    assert.deepEqual([wallet.bound.length, sends.bound.length], [0, 1]);
    await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, typed(80002)] }), WalletRefusal);
    await assert.rejects(wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: "0x0000000000000000000000000000000000000001" }] }), WalletRefusal);
  });
  it("asks its step about a call for a stand-in too, when it sends", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    wallet.standIn = { signed: [], got: [] };
    wallet.allows = () => {
      throw new Error("not expected");
    };
    await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] }), WalletRefusal);
    assert.deepEqual([wallet.standIn.signed, wallet.bound, wallet.why], [[], [], "not expected"]);
  });
  it("sends the harness's own transactions without asking its step, and none when it holds", async () => {
    const to = "0x0000000000000000000000000000000000000001";
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport, allowedTo: [to] });
    wallet.allows = wallet.onAsked = () => {
      throw new Error("not expected");
    };
    const hash = await wallet.sendOwn({ to, data: "0x" });
    assert.deepEqual([wallet.sent, wallet.asked, wallet.held], [[hash], [], undefined]);
    await assert.rejects(wallet.sendOwn({ to: `0x${"02".repeat(20)}`, data: "0x" }), /not one the journey trades with/);
    calls.length = 0;
    const holds = testnetWallet({ key: KEY, transport, holds: true });
    await assert.rejects(holds.sendOwn({ to, data: "0x" }), /sends nothing in this run/);
    assert.deepEqual([holds.sent, calls], [[], []]);
  });
  it("says no when the person does, which is not holding back", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds: true });
    wallet.refuses = true;
    await assert.rejects(wallet.request({ method: "eth_requestAccounts" }), WalletRefusal);
    await assert.rejects(wallet.request({ method: "personal_sign", params: [login, wallet.address] }), WalletRefusal);
    assert.equal(wallet.held, undefined);
  });
  it("says no to what the person picks, and yes to the rest", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    let asked = 0;
    wallet.refuses = () => ++asked > 1;
    await wallet.request({ method: "eth_requestAccounts" });
    await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] });
    await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] }), WalletRefusal);
    assert.deepEqual([wallet.bound.length, wallet.held], [1, undefined]);
  });
  it("names the account it was switched to, and signs nothing for it or for its own", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    await wallet.request({ method: "eth_requestAccounts" });
    const other = `0x${"bb".repeat(20)}` as Hex;
    wallet.switchedTo = other;
    assert.deepEqual(await wallet.request({ method: "eth_accounts" }), [other]);
    for (const from of [other, wallet.address]) await assert.rejects(wallet.request({ method: "personal_sign", params: [login, from] }), WalletRefusal);
  });
  it("passes reads through to the testnet RPC", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    assert.equal(await w.request({ method: "eth_getBalance", params: [w.address, "latest"] }), "0xde0b6b3a7640000");
    assert.equal(calls.at(-1)!.chainId, 80002);
  });

  it("answers the page with the EIP-1193 code of each refusal", async () => {
    const { transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    assert.equal((await answer(w, { method: "wallet_switchEthereumChain", params: [{ chainId: "0x1" }] })).error?.code, 4902);
    assert.equal((await answer(w, { method: "eth_sign", params: [w.address, "0x00"] })).error?.code, 4200);
    assert.equal((await answer(w, { method: "personal_sign", params: ["0x00", "0x000000000000000000000000000000000000dEaD"] })).error?.code, 4001);
  });
});

describe("keyFrom", () => {
  it("reads a hex key with or without 0x, and names the variable, never the value, when it is wrong", () => {
    assert.equal(keyFrom({ K: KEY.slice(2) }, "K"), KEY);
    assert.throws(() => keyFrom({}, "K"), /K is not set/);
    assert.throws(
      () => keyFrom({ K: "0xnot-a-key-secret" }, "K"),
      (e: Error) => /K is not a 32-byte/.test(e.message) && !e.message.includes("secret"),
    );
  });
});
