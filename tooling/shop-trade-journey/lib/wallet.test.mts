import { localOrigin, localWallet } from "./relay-fixture.mts";
import { armSimulation } from "./relay-access.mts";
// The testnet wallet: what it signs, what it sends and, above all, what it refuses. No network: the
// chain RPC is a recorded fake.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { custom, encodeFunctionData, erc20Abi, HttpRequestError, RpcRequestError, keccak256, parseGwei, parseTransaction, recoverMessageAddress, recoverTypedDataAddress, stringToHex, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { CALLS } from "./asked.mts";
import { dispatch, answer, keyFrom, testnetWallet, WalletRefusal, type TestnetWallet } from "./wallet.mts";

// A fresh key per run that only ever signs here.
const KEY = generatePrivateKey();

/** `estimate`: the gas that its node says a transaction takes. */
function fakeRpc(estimate = "0x5208") {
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
            return estimate;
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
      // What this chain doesn't answer is not worth asking again.
    }, { retryCount: 0 });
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

  it("rechecks the seller before each payment signature, including after approval", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    let seller = true;
    w.beforePayment = async () => { if (!seller) throw new Error("already taken"); };
    const ask = () => w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: w.address, data: "0x" }] });
    await ask();
    seller = false;
    await assert.rejects(ask(), /already taken/);
    assert.equal(w.submissions, 1);
    assert.equal(calls.filter(c => c.method === "eth_sendRawTransaction").length, 1);
  });

  it("sends only to the contracts it is allowed, when given a list", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport, allowedTo: ["0x00000000000000000000000000000000000000AA"] });
    await w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x00000000000000000000000000000000000000aa", data: "0x" }] });
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", data: "0x" }] }), WalletRefusal);
    await assert.rejects(w.request({ method: "eth_sendTransaction", params: [{ from: w.address, data: "0x60" }] }), WalletRefusal);
    assert.equal(calls.filter((c) => c.method === "eth_sendRawTransaction").length, 1);
  });

  it("sends to a contract only on the chain it is allowed on, whether the page asks or the harness does", async () => {
    const { calls, transport } = fakeRpc();
    const [here, there] = ["0x00000000000000000000000000000000000000aa", "0x00000000000000000000000000000000000000bb"];
    const w = testnetWallet({ key: KEY, transport, allowedTo: { 80002: [here!], 11155111: [there!] } });
    const asks = (to: string) => w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to, data: "0x" }] });
    await assert.rejects(asks(there!), WalletRefusal);
    await assert.rejects(w.sendOwn({ to: here!, data: "0x" }, 11155111), WalletRefusal);
    await assert.rejects(w.sendOwn({ to: there!, data: "0x" }, 1), WalletRefusal);
    await asks(here!);
    // The harness sends on the run's testnet, wherever the page left the wallet.
    await w.sendOwn({ to: there!, data: "0x" }, 11155111);
    await w.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    await assert.rejects(asks(here!), WalletRefusal);
    await asks(there!);
    const sent = calls.filter((c) => c.method === "eth_sendRawTransaction").map((c) => parseTransaction((c.params as [Hex])[0]));
    assert.deepEqual(sent.map((t) => [t.chainId, t.to]), [[80002, here], [11155111, there], [11155111, there]]);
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

  it("keeps the only submission and its hash when the page loses the reply", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    w.dropNextReply = true;
    const reply = await answer(w, { method: "eth_sendTransaction", params: [{ from: w.address, to: w.address }] });
    assert.match(reply.error!.message, /connection was lost/);
    assert.equal(reply.result, undefined);
    assert.equal(calls.filter((call) => call.method === "eth_sendRawTransaction").length, 1);
    assert.deepEqual([w.submissions, w.sent.length, w.lost, w.dropNextReply], [1, 1, 0, false]);
  });

  it("signs a transaction locally for the current testnet and broadcasts it there", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    const hash = await w.request({ method: "eth_sendTransaction", params: [{ from: w.address, to: "0x0000000000000000000000000000000000000002", value: "0x0", data: "0x" }] });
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
  const declined = (w: TestnetWallet) => w.wanted.filter((one) => one.declined).map((one) => one.asked.what);
  it("holds back whatever could cost gas, and still signs in", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport, holds: true });
    await wallet.request({ method: "personal_sign", params: [login, wallet.address] });
    assert.deepEqual(declined(wallet), []);
    for (const req of [
      { method: "eth_signTypedData_v4", params: [wallet.address, typed(80002)] },
      { method: "eth_signTypedData_v4", params: [wallet.address, meta] },
      { method: "eth_sendTransaction", params: [{ from: wallet.address, to: "0x0000000000000000000000000000000000000001" }] },
      { method: "personal_sign", params: [stringToHex("Anything else"), wallet.address] },
    ]) await assert.rejects(wallet.request(req), (e: WalletRefusal) => e.code === 4001 && e.message === "User rejected the request.", req.method);
    assert.deepEqual([wallet.sent, wallet.bound, calls], [[], [], []]);
    assert.equal(wallet.wanted.length, 5);
    assert.deepEqual([declined(wallet).length, declined(wallet)[0]], [4, "to sign a Trade for DecentralandMarketplace"]);
  });
  const localSimulation = async (wallet: ReturnType<typeof testnetWallet>) => {
    localWallet(wallet);
    return armSimulation({ wallet, address: wallet.address, page: { url: () => localOrigin } } as never);
  };
  for (const [id, denied] of [["20k", false], ["22e", false], ["01d", false], ["22e", true]] as const) it(
    `gives a ${denied ? "denied signing account" : "public page"} no signing exception for UC-${id}`, async () => {
    const { isolateRelay } = await import("./polygon-relay.mts");
    const { fakeRelay } = await import("./stage.mts");
    const wallet = testnetWallet({ key: KEY, chainId: 11155111, transport: fakeRpc().transport, holds: true });
    const origin = denied ? localOrigin : "https://shop.example";
    if (denied) localWallet(wallet, wallet.address);
    let signed = 0;
    const empty = async () => {};
    const actor = { wallet, address: wallet.address, cut: [], page: { url: () => origin, route: empty, evaluate: empty },
      context: { route: empty, exposeBinding: empty, addInitScript: empty } } as unknown as import("./scenarios.mts").Person;
    try {
      if (id === "01d") await fakeRelay(actor, "refuses");
      else await isolateRelay(actor, origin, id);
      wallet.signedMeta = () => { signed++; };
      await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] });
    } catch { /* The runner may refuse at arming or at the wallet. */ }
    assert.equal(signed, 0);
    assert.equal(wallet.standIn, undefined);
  });
  for (const name of ["Amoy", "Sepolia"] as const) it("checks " + name + " again before a second simulated relay signature", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds: true });
    const { nodes } = localWallet(wallet);
    const standIn = await armSimulation({ wallet, address: wallet.address, page: { url: () => localOrigin } } as never);
    const sign = () => wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] });
    await sign();
    const { chain } = nodes[name];
    Object.assign(chain, { request: async ({ method }: { method: string }) =>
      method === "web3_clientVersion" ? "other/test" : chain.chain.id });
    await assert.rejects(sign(), WalletRefusal);
    assert.equal(standIn.signed.length, 1);
  });
  it("signs a call for the relay while the relay is a stand-in, and nothing else", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds: true });
    const standIn = await localSimulation(wallet);
    const signature = (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] })) as Hex;
    assert.match(signature, /^0x[0-9a-f]{130}$/);
    assert.deepEqual(standIn.signed, [signature]);
    const sends = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    await sends.request({ method: "eth_signTypedData_v4", params: [sends.address, meta] });
    assert.deepEqual([wallet.bound.length, sends.bound.length], [0, 1]);
    await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, typed(80002)] }), WalletRefusal);
    await assert.rejects(wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: "0x0000000000000000000000000000000000000001" }] }), WalletRefusal);
  });
  it("asks its step about a call for a stand-in too, whether it sends or holds", async () => {
    for (const holds of [false, true]) {
      const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds });
      const standIn = await localSimulation(wallet);
      wallet.allows = () => {
        throw new Error("not expected");
      };
      await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] }), WalletRefusal);
      assert.deepEqual([standIn.signed, wallet.bound, wallet.wanted.map((w) => w.why)], [[], [], ["not expected"]]);
    }
  });
  it("signs or sends a payment with Credits only when its step takes the credit in it, once the site's answer is read", async () => {
    const credit = (salt: Hex) => ({ salt, value: 1n, expires: 1n, signature: "0x12", most: 1n, cents: 10, items: [] });
    const [mine, other] = [`0x${"0a".repeat(32)}`, `0x${"0b".repeat(32)}`] as const;
    const pays = (salt: Hex) => encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{
      credits: [{ value: 1n, expiresAt: 1n, salt }], creditsSignatures: ["0x12"], externalCall: { target: `0x${"01".repeat(20)}`, selector: "0x00000000", data: "0x", expiresAt: 1n, salt }, customExternalCallSignature: "0x", maxUncreditedValue: 0n, maxCreditedValue: 1n,
    }] });
    const signs = (salt: Hex) => JSON.stringify({ ...JSON.parse(meta), types: { EIP712Domain: JSON.parse(meta).types.EIP712Domain, MetaTransaction: [{ name: "functionSignature", type: "bytes" }] }, message: { functionSignature: pays(salt) } });
    for (const holds of [true, false]) {
      const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds });
      const standIn = await localSimulation(wallet);
      wallet.allows = ({ call, credits }) => {
        if ((call!.args[0] as { credits: { salt: string }[] }).credits[0]!.salt !== credits![0]!.salt) throw new Error("another credit");
      };
      let read!: () => void;
      wallet.credits = [new Promise((done) => (read = () => done(credit(mine))))];
      const [refused, taken] = [other, mine].map((salt) => wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, signs(salt)] }));
      const answers = Promise.allSettled([refused, taken]);
      assert.deepEqual(standIn.signed, []);
      read();
      const [no, yes] = await answers;
      assert.equal(no.status, "rejected");
      assert.deepEqual([standIn.signed, wallet.wanted.map((w) => w.why)], [[(yes as PromiseFulfilledResult<unknown>).value], ["another credit", undefined]]);
      await assert.rejects(wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: `0x${"01".repeat(20)}`, data: pays(other) }] }), WalletRefusal);
      // One that holds says no to its own transactions before that.
      assert.deepEqual([wallet.sent, wallet.wanted.at(-1)!.why], [[], holds ? undefined : "another credit"]);
    }
  });
  it("writes a request down before it decides anything, and one that it refuses as it is too", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, allowedTo: [], holds: true });
    const refused = [
      { method: "eth_signTypedData_v4", params: [wallet.address, typed(137)] },
      { method: "eth_signTypedData_v4", params: [wallet.address, "not JSON"] },
      { method: "eth_sendTransaction", params: [{ from: wallet.address, to: "0x0000000000000000000000000000000000000001" }] },
      { method: "personal_sign", params: [login, `0x${"bb".repeat(20)}`] },
      ...["eth_sign", "eth_signTypedData", "eth_signTypedData_v3", "wallet_sendCalls"].map((method) => ({ method, params: [wallet.address, "0x00"] })),
    ].map((req, n) => {
      const answer = wallet.request(req);
      assert.equal(wallet.wanted.length, n + 1);
      return assert.rejects(answer);
    });
    await Promise.all(refused);
    assert.equal(declined(wallet).length, 8);
    for (const { why } of wallet.wanted) assert.match(why!, /^the wallet was asked for what it never does: (?!refused)/);
    await wallet.request({ method: "eth_accounts" });
    assert.equal(wallet.wanted.length, 8);
  });
  it("answers nothing to another page, and writes down what that one asked to sign", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport });
    for (const req of [{ method: "eth_accounts" }, { method: "eth_blockNumber" }, { method: "personal_sign", params: [login, wallet.address] }]) assert.equal((await answer(wallet, req, "https://other.example")).error?.code, 4100);
    assert.deepEqual([calls, wallet.wanted.map((w) => w.why)], [[], ["the wallet was asked for what it never does: https://other.example is not the Shop's page"]]);
  });
  it("sends the harness's own transactions without asking its step, and none when it holds", async () => {
    const to = "0x0000000000000000000000000000000000000001";
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport, allowedTo: [to] });
    wallet.allows = wallet.onAsked = () => {
      throw new Error("not expected");
    };
    const hash = await wallet.sendOwn({ to, data: "0x" });
    assert.deepEqual([wallet.sent, wallet.wanted], [[hash], []]);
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
    assert.deepEqual(declined(wallet), []);
  });
  it("says no to what the person picks, and yes to the rest", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    let asked = 0;
    wallet.refuses = () => ++asked > 1;
    await wallet.request({ method: "eth_requestAccounts" });
    await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] });
    await assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] }), WalletRefusal);
    assert.deepEqual([wallet.bound.length, declined(wallet)], [1, []]);
  });
  it("tells the step of what the person says no to, and keeps what it says against it", async () => {
    for (const holds of [true, false]) {
      const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds });
      wallet.refuses = true;
      const told: string[] = [];
      wallet.allows = (asked) => void told.push(asked.what);
      const sign = () => assert.rejects(wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, meta] }), WalletRefusal);
      await sign();
      assert.deepEqual([told.length, declined(wallet), wallet.bound], [1, [], []]);
      wallet.allows = () => {
        throw new Error("not that one");
      };
      await sign();
      assert.deepEqual([wallet.wanted.map((w) => w.why), wallet.bound], [[undefined, "not that one"], []]);
    }
  });
  it("says who is asked and for which chain, and sends a transaction where it was asked to", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport });
    for (const chain of [80002, 11155111]) await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, typed(chain)] });
    // The page switches it to the other testnet while the person looks at the transaction.
    wallet.onAsked = async () => void (await wallet.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] }));
    calls.length = 0;
    await wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: `0x${"01".repeat(20)}`, data: "0x" }] });
    assert.deepEqual(wallet.wanted.map((w) => w.asked.by), [80002, 11155111, 80002].map((chain) => ({ from: wallet.address, chain })));
    assert.deepEqual([wallet.chainId(), [...new Set(calls.map((c) => c.chainId))]], [11155111, [80002]]);
    calls.length = 0;
    await wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: `0x${"01".repeat(20)}`, data: "0x" }] });
    assert.deepEqual([wallet.wanted.at(-1)!.asked.by!.chain, [...new Set(calls.map((c) => c.chainId))]], [11155111, [11155111]]);
  });
  it("names the account it was switched to, and signs nothing for it or for its own", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    await wallet.request({ method: "eth_requestAccounts" });
    const other = `0x${"bb".repeat(20)}` as Hex;
    wallet.switchedTo = other;
    assert.deepEqual(await wallet.request({ method: "eth_accounts" }), [other]);
    for (const from of [other, wallet.address]) await assert.rejects(wallet.request({ method: "personal_sign", params: [login, from] }), WalletRefusal);
    await assert.rejects(wallet.request({ method: "personal_sign", params: [stringToHex("Anything else"), other] }), WalletRefusal);
    assert.deepEqual(wallet.wanted.map((w) => [w.asked.what, w.declined ?? false]), [["to sign “Decentraland Login”", false], ["for personal_sign", true], ["for personal_sign", true]]);
  });
  it("lets the site ask the account it was switched to for one login, and declines it", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    const other = `0x${"bb".repeat(20)}` as Hex;
    Object.assign(wallet, { switchedTo: other, signsIn: true, allows: () => { throw new Error("not expected"); } });
    for (let n = 0; n < 2; n++) await assert.rejects(wallet.request({ method: "personal_sign", params: [login, other] }), WalletRefusal);
    assert.deepEqual(wallet.wanted.map((w) => w.why), [undefined, "not expected"]);
    // Its own account's is refused, also while the other one's is still awaited.
    wallet.signsIn = true;
    await assert.rejects(wallet.request({ method: "personal_sign", params: [login, wallet.address] }), /asked to act for/);
    assert.match(wallet.wanted.at(-1)!.why!, /asked for what it never does/);
  });
  it("fails the step that asks its other account to connect or to change network, unless that one is signing in", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    await wallet.request({ method: "eth_requestAccounts" });
    const other = `0x${"bb".repeat(20)}` as Hex;
    const asks = [["eth_requestAccounts", []], ["wallet_requestPermissions", []], ["wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]]] as const;
    Object.assign(wallet, { switchedTo: other, signsIn: true });
    for (const [method, params] of asks) await wallet.request({ method, params: [...params] });
    assert.deepEqual([wallet.wanted, wallet.chainId()], [[], 11155111]);
    delete wallet.signsIn;
    for (const [method, params] of asks) await assert.rejects(wallet.request({ method, params: [...params] }), { code: 4001 });
    assert.deepEqual(wallet.wanted.map((x) => [x.asked.what, x.declined]), [["to connect its other account", true], ["to connect its other account", true], ["to change its network", true]]);
  });
  it("names no account while it is locked, signs and sends nothing, and still says its chain", async () => {
    const rpc = fakeRpc();
    const w = testnetWallet({ key: KEY, transport: rpc.transport });
    await w.request({ method: "eth_requestAccounts" });
    const asked: string[] = [];
    w.onAsked = async (what) => void asked.push(what);
    w.locked = true;
    assert.deepEqual([await w.request({ method: "eth_accounts" }), await w.request({ method: "eth_chainId" })], [[], "0x13882"]);
    // Whatever a page asks of it meanwhile fails the step.
    for (const [method, params] of [["eth_requestAccounts", []], ["wallet_requestPermissions", []], ["wallet_switchEthereumChain", [{ chainId: "0xaa36a7" }]]] as const) {
      await assert.rejects(w.request({ method, params: [...params] }), { code: 4001 });
    }
    assert.deepEqual([asked, w.wanted.map((x) => [x.declined, x.why])], [Array(3).fill("to be unlocked"), Array(3).fill([true, "the wallet was asked to be unlocked, which this step does not expect"])]);
    assert.equal(w.chainId(), 80002);
    const to = `0x${"ab".repeat(20)}`;
    for (const [method, params] of [["personal_sign", [login, w.address]], ["eth_signTypedData_v4", [w.address, typed({ salt: 80002 })]], ["eth_sendTransaction", [{ from: w.address, to }]]] as const) {
      await assert.rejects(w.request({ method, params: [...params] }), { code: 4100 });
      assert.match(w.wanted.at(-1)!.why!, /while it is locked/);
    }
    assert.deepEqual([w.bound, w.sent, rpc.calls], [[], [], []]);
    w.locked = false;
    assert.deepEqual(await w.request({ method: "eth_accounts" }), [w.address]);
  });
  it("forgets a transaction that the node refused for lack of funds, however much it adds, and no other", async () => {
    const reason = "insufficient funds for gas * price + value";
    for (const [message, kept] of [[reason, false], [reason + ": balance 1, tx cost 3, overshot 2", false], [reason + " in a nested call", true], ["already known", true], ["nonce too low: " + reason, true]] as const) {
      const hashes: string[] = [];
      const sends = dispatch("0x01", hash => { hashes.push(hash); return () => { hashes.pop(); }; }, async () => { throw new RpcRequestError({ url: "https://rpc.example.com", body: {}, error: { code: -32000, message } }); });
      await assert.rejects(sends);
      assert.equal(hashes.length, Number(kept), message);
    }
  });
  it("counts a transaction that the node never answered for, and none that was never sent", async () => {
    const silent = new HttpRequestError({ url: "https://rpc.example.com" });
    for (const [fails, why, tracked] of [["eth_sendRawTransaction", silent, 1], ["eth_sendRawTransaction", new RpcRequestError({ url: "https://rpc.example.com", body: {}, error: { code: -32000, message: "insufficient funds for gas * price + value" } }), 0], ["eth_getBlockByNumber", silent, 0], ["eth_estimateGas", silent, 0], ["eth_getTransactionCount", silent, 0]] as const) {
      const { calls, transport } = fakeRpc();
      const cut = (chainId: number) => (o: never) => {
        const t = transport(chainId)(o);
        return { ...t, request: async (r: { method: string }) => {
          if (r.method === fails) throw why;
          return t.request(r as never);
        } };
      };
      const wallet = testnetWallet({ key: KEY, transport: cut as never });
      // As a page that names the gas, so that nothing is read for it.
      const page = () => wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: `0x${"aa".repeat(20)}`, data: "0x", gas: "0x5208" }] });
      await assert.rejects(fails === "eth_estimateGas" ? wallet.sendOwn({ to: `0x${"aa".repeat(20)}`, data: "0x" }) : page(), why === silent ? /./ : /exceeds the balance of the account/);
      assert.deepEqual([wallet.lost, wallet.sent.length], [0, tracked], `${fails}: ${why.name}`);
      assert.ok(!calls.some((c) => c.method === "eth_sendRawTransaction"), fails);
    }
  });
  it("lets a sign-in alone ask for a login, and only for one", async () => {
    for (const holds of [false, true]) {
      const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport, holds });
      wallet.allows = () => {
        throw new Error("not expected");
      };
      const signs = () => wallet.request({ method: "personal_sign", params: [login, wallet.address] });
      await assert.rejects(signs(), WalletRefusal);
      wallet.signsIn = true;
      await signs();
      await assert.rejects(signs(), WalletRefusal);
      assert.deepEqual([wallet.wanted.map((w) => w.why), wallet.bound], [["not expected", undefined, "not expected"], []]);
    }
  });
  it("writes down and refuses every method that it doesn't know to be a read", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport });
    const unknown = ["eth_sendRawTransactionSync", "eth_getEncryptionPublicKey", "eth_decrypt", "wallet_invokeMethod", "any_other"];
    for (const method of unknown) await assert.rejects(wallet.request({ method, params: ["0x00"] }), (e: WalletRefusal) => e.code === 4200);
    assert.deepEqual([calls, wallet.wanted.map((w) => w.asked.what), wallet.wanted.every((w) => w.declined && w.why)], [[], unknown.map((m) => `for ${m}`), true]);
  });
  it("tells its step of the very call that it sends, and refuses one with two, with the chain's coin or with too much gas", async () => {
    const { calls, transport } = fakeRpc();
    const wallet = testnetWallet({ key: KEY, transport });
    const [to, approve, other] = [`0x${"01".repeat(20)}` as Hex, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [`0x${"02".repeat(20)}`, 5n] }), "0x12345678"];
    const sends = (tx: object) => wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to, ...tx }] });
    await sends({ input: approve, value: "0x0" });
    await sends({ data: approve, input: approve.toUpperCase().replace("0X", "0x") });
    const sent = calls.filter((c) => c.method === "eth_sendRawTransaction").map((c) => parseTransaction((c.params as [Hex])[0]));
    assert.deepEqual([sent.map((t) => t.data), wallet.wanted.map((w) => w.asked.call?.name)], [[approve, approve], ["approve", "approve"]]);
    calls.length = 0;
    await assert.rejects(sends({ data: approve, input: other }), /two different calls/);
    await assert.rejects(sends({ data: approve, value: "0x1" }), /gives away 1 wei/);
    await assert.rejects(sends({ data: approve, gas: "0x1e8481" }), /may take 2000001 gas/);
    assert.deepEqual([calls, wallet.wanted.slice(2).map((w) => w.declined)], [[], [true, true, true]]);
    await sends({ data: approve, gas: "0x1e8480" });
    assert.equal(parseTransaction((calls.find((c) => c.method === "eth_sendRawTransaction")!.params as [Hex])[0]).gas, 2_000_000n);
  });
  it("holds the same limit for the gas that the node says, when the page names none", async () => {
    for (const [estimate, goes] of [["0x1e8480", true], ["0x1e8481", false]] as const) {
      const { calls, transport } = fakeRpc(estimate);
      const wallet = testnetWallet({ key: KEY, transport });
      const sends = [
        () => wallet.request({ method: "eth_sendTransaction", params: [{ from: wallet.address, to: `0x${"01".repeat(20)}`, data: "0x" }] }),
        () => wallet.sendOwn({ to: `0x${"01".repeat(20)}`, data: "0x" }),
      ];
      for (const send of sends) await (goes ? send() : assert.rejects(send(), /may take 2000001 gas/));
      const raw = calls.filter((c) => c.method === "eth_sendRawTransaction").map((c) => parseTransaction((c.params as [Hex])[0]).gas);
      assert.deepEqual([raw, wallet.sent.length, wallet.lost], [goes ? [2_000_000n, 2_000_000n] : [], goes ? 2 : 0, 0]);
    }
  });
  it("tells its step only of the fields that it signs, and signs the same with or without the rest", async () => {
    const wallet = testnetWallet({ key: KEY, transport: fakeRpc().transport });
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [`0x${"02".repeat(20)}`, 5n] });
    const data = { domain: { name: "Any", version: "1", verifyingContract: "0x0000000000000000000000000000000000000001", salt: salt(80002) }, types: { MetaTransaction: [{ name: "functionData", type: "bytes" }] }, primaryType: "MetaTransaction", message: { functionData: "0x12345678" } };
    const sign = (message: object) => wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify({ ...data, message: { ...data.message, ...message } })] });
    // The call that nobody signs is one a person would agree to.
    assert.equal(await sign({ functionSignature: approve }), await sign({}));
    assert.deepEqual(wallet.wanted.map((w) => w.asked.call), [undefined, undefined]);
  });
  it("passes reads through to the testnet RPC", async () => {
    const { calls, transport } = fakeRpc();
    const w = testnetWallet({ key: KEY, transport });
    assert.equal(await w.request({ method: "eth_getBalance", params: [w.address, "latest"] }), "0xde0b6b3a7640000");
    assert.equal(calls.at(-1)!.chainId, 80002);
  });

  it("reads what is staged for its chain only while it holds, and the chain for anything else", async () => {
    const [to, data, staged] = [`0x${"Ab".repeat(20)}`, "0x1234", `0x${"0".repeat(63)}1`] as [Hex, Hex, Hex];
    const reads = (chainId: number, at: string, asked: Hex) => (chainId === 80002 && at === to.toLowerCase() && asked === data ? staged : null);
    const { transport } = fakeRpc();
    const [holds, sends] = [true, false].map((h) => testnetWallet({ key: KEY, transport, holds: h })) as [TestnetWallet, TestnetWallet];
    for (const w of [holds, sends]) w.reads.push(reads);
    const ask = (w: TestnetWallet, call: object) => w.request({ method: "eth_call", params: [call, "latest"] });
    assert.equal(await ask(holds, { to, data }), staged);
    // The recorded RPC knows no eth_call: getting to it is what the rest must do.
    await assert.rejects(ask(holds, { to, data: "0x5678" }), /unexpected eth_call/);
    await assert.rejects(ask(holds, { data }), /unexpected eth_call/);
    await assert.rejects(ask(sends, { to, data }), /unexpected eth_call/);
    await holds.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
    await assert.rejects(ask(holds, { to, data }), /unexpected eth_call/);
  });

  it("keeps which count of its LAND a rental listing was signed for", async () => {
    const w = testnetWallet({ key: KEY, chainId: 11155111, transport: fakeRpc().transport });
    const uints = (...names: string[]) => names.map((name) => ({ name, type: "uint256[]" }));
    const listing = {
      domain: { name: "Rentals", version: "1", chainId: 11155111, verifyingContract: "0xe70db6319e9cee3f604909bdade58d1f5c1cf702" },
      types: { Listing: [{ name: "signer", type: "address" }, { name: "contractAddress", type: "address" }, { name: "tokenId", type: "uint256" }, { name: "expiration", type: "uint256" }, ...uints("indexes", "pricePerDay", "maxDays", "minDays"), { name: "target", type: "address" }] },
      primaryType: "Listing",
      message: { signer: w.address, contractAddress: `0x${"2".repeat(40)}`, tokenId: "7", expiration: "4102444800", indexes: ["1", "2", "3"], pricePerDay: ["1"], maxDays: ["1"], minDays: ["1"], target: `0x${"0".repeat(40)}` },
    };
    await w.request({ method: "eth_requestAccounts" });
    await w.request({ method: "eth_signTypedData_v4", params: [w.address, JSON.stringify(listing)] });
    assert.deepEqual(w.rentals.map((r) => [r.contract, r.tokenId, r.index]), [[`0x${"2".repeat(40)}`, "7", "3"]]);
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
