import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeFunctionData, erc20Abi, keccak256, parseEther, toHex, zeroHash, type Hex } from "viem";
import { openActor } from "./actor.mts";
import { SEPOLIA_LAND } from "./contracts.mts";
import { cancelCall } from "./direct.mts";
import { cancellation } from "./email-budget.mts";
import { checkedTransaction, emailHandlers, guardEmail, emailDiagnostics, offerAllowance, protectEmail, refusedRead, simulateOfferAllowance } from "./email-gate.mts";
import { initiate, complete } from "./email-login.mts";
import { SEPOLIA } from "./places.mts";
import { TYPES } from "./staged.mts";
import { maskEnd, signs, onlyThe, cancels } from "./stops.mts";
import { testnetWallet } from "./wallet.mts";

const account = privateKeyToAccount(generatePrivateKey());
const origin = "https://shop.example";
const chainId = SEPOLIA.chain.id;

async function bootstrap() {
  const frame = {};
  let here = origin + "/auth/login";
  const page = { url: () => here, mainFrame: () => frame, on: () => {} };
  const handlers: ((route: unknown) => Promise<void>)[] = [];
  let socket!: (ws: { close(): Promise<void> }) => Promise<void>;
  const context = {
    setDefaultNavigationTimeout() {}, newPage: async () => page, routeWebSocket: async (_: string, handler: typeof socket) => { socket = handler; },
    route: async (_: unknown, handler: typeof handlers[number]) => { handlers.push(handler); },
  };
  const email = "test@example.com";
  const a = await openActor({ newContext: async () => context } as never, {
    name: "A", mail: { address: email, watch: async () => { throw new Error(); } }, sites: origin,
    chainId, holds: true, allowedTo: [], emailGuard: { caseId: "login", login: email, nonce: 0, pending: async () => 0, budget: 0n, rpc: "" },
  });
  assert.ok(socket);
  const sent: string[] = [];
  const post = (url: string, body?: unknown, reply: unknown = {}, child = false, status = 200) => handlers.at(-1)!({
    request: () => ({
      url: () => url, frame: () => child ? {} : frame, method: () => body ? "POST" : "GET",
      postData: () => JSON.stringify(body), resourceType: () => child ? "document" : "fetch", isNavigationRequest: () => child,
    }),
    fetch: async (o: { maxRedirects: number }) => {
      assert.equal(o.maxRedirects, 0);
      sent.push(url);
      return { status: () => status, ok: () => status === 200, json: async () => reply };
    },
    fulfill: async () => {}, abort: async () => {},
  });
  const challenge = origin + "/internal/thirdweb-sign";
  const message = ["Decentraland Login", "Ephemeral address: " + SEPOLIA.mana.toLowerCase(), "Expiration: " + new Date(Date.now() + 30 * 86_400_000).toISOString()].join("\n");
  const auth = { method: "email", email };
  const login = async () => {
    a.wallet.signsIn = true;
    await post(initiate, auth);
    await post(complete, { ...auth, code: "111111" }, { token: "session", walletAddress: account.address });
  };
  return { a, sent, post, challenge, login, socket, go: (url: string) => { here = url; },
    body: { kind: "message", token: "session", from: account.address, chainId: 1, message } };
}

test("a socket closes and cuts off subsequent requests", async () => {
  const { a, socket, post, sent } = await bootstrap();
  let closed = false;
  await socket({ close: async () => { closed = true; } });
  assert.equal(closed, true);
  assert.deepEqual(a.cut, ["email-socket-refused"]);
  await post(origin + "/assets/test.js");
  assert.deepEqual(sent, []);
});

test("the bootstrap accepts exactly one expected challenge and refuses a second even when rearmed", async () => {
  for (const repeat of [true, false]) {
    const { a, sent, post, challenge, login, body, go } = await bootstrap();
    await login();
    const response = { signature: await account.signMessage({ message: body.message }) };
    await post(challenge, body, response);
    if (repeat) {
      a.wallet.signsIn = true;
      await post(challenge, body, response);
    }
    go(origin + "/shop");
    assert.deepEqual(sent, [initiate, complete, challenge]);
    if (repeat) await assert.rejects(a.finishEmail!());
    else await a.finishEmail!();
  }
});
test("the bootstrap refuses other origins, malformed challenges, signing, sends, child documents and redirected reads", async () => {
  for (const trial of ["origin", "message", "typed", "send", "child", "redirect", "destination", "rpc", "enclave", "unexpected"]) {
    const { a, sent, post, challenge, login, body, go } = await bootstrap();
    await login();
    if (trial === "origin") {
      go("https://other.example/auth/login");
      assert.throws(() => a.checkLogin!());
      await post(challenge, body);
    } else if (trial === "message") await post(challenge, { ...body, message: body.message + "\nextra" });
    else if (trial === "typed") await post(challenge, { ...body, kind: "typedData" });
    else if (trial === "send") await post(origin + "/rpc/sepolia", { method: "eth_sendRawTransaction", params: ["0x01"], id: 1, jsonrpc: "2.0" });
    else if (trial === "child") await post(origin + "/shop", undefined, {}, true);
    else if (trial === "redirect") await post(origin + "/assets/test.js", undefined, {}, false, 302);
    else if (trial === "destination") await post("https://other.example/private-marker/sign");
    else if (trial === "rpc") await post("https://other.example/rpc/sepolia", { method: "eth_blockNumber", params: [], id: 1, jsonrpc: "2.0" });
    else if (trial === "enclave") await post("https://embedded-wallet.thirdweb.com/api/v1/enclave-wallet/sign-transaction", {});
    else { delete a.wallet.signsIn; await post(challenge, body); }
    assert.equal(sent.length, trial === "redirect" ? 3 : 2, trial);
    assert.equal(a.cut.length, 1, trial);
    assert.ok(!a.cut.join().includes("private-marker"));
    await assert.rejects(a.finishEmail!());
  }
});

const token = { contract: SEPOLIA_LAND, tokenId: "6" };
const signer = account.address.toLowerCase();
const amount = String(parseEther("1"));
const salt = toHex(1, { size: 32 });
const offer = () => {
  const effective = Date.now();
  const expiration = maskEnd(1);
  const checks = { uses: "1", expiration: String(expiration), effective: String(Math.floor(effective / 1000)), salt,
    contractSignatureIndex: "0", signerSignatureIndex: "0", allowedRoot: zeroHash, externalChecks: [] };
  const typedData = {
    domain: { name: SEPOLIA.signsAs, version: "1.0.0", verifyingContract: SEPOLIA.marketplace, salt: toHex(chainId, { size: 32 }) },
    types: TYPES, primaryType: "Trade", message: { checks,
      sent: [{ assetType: "1", contractAddress: SEPOLIA.mana, value: amount, extra: "0x" }],
      received: [{ assetType: "3", contractAddress: token.contract, value: token.tokenId, extra: "0x", beneficiary: signer }],
    },
  };
  const publication = (signature: Hex) => ({
    signer, signature, chainId, network: "ETHEREUM", type: "bid",
    checks: { ...checks, uses: 1, effective, expiration: expiration * 1000, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x" },
    sent: [{ assetType: 1, contractAddress: SEPOLIA.mana, amount, extra: "" }],
    received: [{ assetType: 3, contractAddress: token.contract, tokenId: token.tokenId, extra: "", beneficiary: signer }],
  });
  return { request: { kind: "typedData", from: signer, token: "session", typedData, chainId }, publication };
};

test("only dry offer steps can simulate the exact marketplace allowance", () => {
  const wallet = (holds: boolean) => testnetWallet({ chainId, address: account.address, allowedTo: [], holds });
  const a = wallet(true);
  assert.throws(() => simulateOfferAllowance(wallet(false), false));
  assert.throws(() => simulateOfferAllowance(a, true));
  const read = (spender: Hex) => ({ id: 1, method: "eth_call", jsonrpc: "2.0", params: [{ to: SEPOLIA.mana,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [account.address, spender] }) }] });
  const query = read(SEPOLIA.marketplace);
  assert.equal(offerAllowance(a, "UC-43h", query), undefined);
  simulateOfferAllowance(a, false);
  for (const id of ["UC-43h", "UC-27c"]) {
    assert.equal(BigInt(offerAllowance(a, id, query)!.result), parseEther("1"));
    assert.equal(offerAllowance(a, id, read(SEPOLIA_LAND)), undefined);
  }
  assert.equal(offerAllowance(a, "UC-27e", query), undefined);
});
test("a dry typed offer must match before the wallet declines, without forwarding it", async () => {
  for (const mismatch of [true, false]) {
    const { request } = offer();
    if (mismatch) request.typedData.domain.version = "changed";
    const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA.marketplace], holds: true });
    wallet.allows = signs("offer", token, "1", SEPOLIA, "email");
    const frame = {};
    let handler!: (route: unknown) => Promise<void>;
    const context = { route: async (_: string, f: typeof handler) => { handler = f; } };
    const diagnostics = emailDiagnostics();
    const cut: string[] = [];
    await protectEmail(context as never, { mainFrame: () => frame, url: () => origin + "/shop" } as never, origin, wallet, cut,
      { nonce: 0, pending: async () => 0, chain: { readContract: async () => 0n } as never, budget: 0n, rpc: "", diagnostics, dry: true, caseId: "UC-27c" });
    let forwarded = 0;
    await handler({
      request: () => ({ method: () => "POST", url: () => origin + "/internal/thirdweb-sign", frame: () => frame,
        resourceType: () => "fetch", isNavigationRequest: () => false, postData: () => JSON.stringify(request) }),
      fetch: async () => { forwarded++; }, fallback: async () => { forwarded++; }, abort: async () => {}, fulfill: async () => {},
    });
    assert.equal(forwarded, 0);
    assert.deepEqual(wallet.signed, []);
    assert.equal(wallet.wanted.filter(x => x.declined).length, Number(!mismatch));
    assert.equal(cut.length, Number(mismatch));
    assert.equal(diagnostics.refused.length, Number(mismatch));
  }
});
test("refusals keep only public route labels without queries, numbers, credentials or arbitrary host names", () => {
  const url = new URL("/shop-api/v1/profiles/" + account.address + "/private-marker/123?name=secret", origin);
  assert.deepEqual(refusedRead(url, origin, "GET"), { host: "shop", path: "/shop-api/…/profiles/…/…/…", method: "GET" });
  assert.deepEqual(refusedRead(new URL("https://private-marker.example/secret"), origin, "secret"), { host: "other", path: "/…", method: "other" });
});

const setup = (budget = parseEther("0.0016")) => {
  const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA.mana, SEPOLIA.marketplace], holds: false });
  wallet.allows = signs("offer", token, "1", SEPOLIA, "email");
  wallet.beforeOffer = async () => {};
  const state = { checks: 0, ok: true, cancelled: true, status: "success", signatures: 0, costs: 0, base: 1n, nonce: 0 };
  const chain = {
    request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", toHex(state.base)] } : toHex(1_000_000_000n),
    readContract: async ({ functionName }: { functionName: string }) => functionName === "cancelledSignatures" ? state.cancelled : 0n,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      state.costs++;
      return { transactionHash: hash, from: account.address, gasUsed: 2n, effectiveGasPrice: 3n, status: state.status };
    },
  };
  const audit = { attempts: [], expires: undefined as number | undefined };
  const gate = guardEmail(wallet, { audit, nonce: 0, budget, chain: chain as never, caseId: "UC-27c", pending: async () => state.nonce,
    mainnets: async () => { state.checks++; if (!state.ok) throw new Error(); } });
  const { request, publication } = offer();
  const sign = async () => { state.signatures++; return account.signTypedData(request.typedData as never); };
  const transaction = (to: Hex, data: Hex) => ({ transactionPayload: {
    type: 2, to, data, nonce: "0x0", chainId: toHex(chainId), value: "0x0", gas: "0x10000", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1",
  } });
  const approve = transaction(SEPOLIA.mana, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SEPOLIA.marketplace, BigInt(amount)] }));
  return { gate, request, publication, wallet, state, sign, approve, transaction, audit };
};
test("the next nonce cannot authorize a second payment for the same offer", async () => {
  const { gate, wallet, state, approve } = setup();
  wallet.allows = () => {};
  const raw = await account.signTransaction(checkedTransaction(approve, 0, parseEther("0.0016")));
  await gate.sign(approve, async () => raw);
  await gate.release(raw, async value => keccak256(value));
  state.nonce++;
  const second = { transactionPayload: { ...approve.transactionPayload, nonce: toHex(state.nonce) } };
  let requests = 0;
  await assert.rejects(gate.sign(second, async () => { requests++; return raw; }), /email-call-unexpected/);
  assert.equal(requests, 0);
  assert.equal(wallet.submissions, 1);
  await gate.finish();
});

test("an existing permission below the cancellation reserve and a fresh approval leaving one wei too little both stop before signing", async () => {
  for (const approval of [true, false]) {
    const { gate, request, wallet, state, sign, approve } = setup(cancellation + (approval ? 65536n * 256n : 0n) - 1n);
    if (approval) {
      wallet.allows = () => {};
      await assert.rejects(gate.sign(approve, sign));
    } else await assert.rejects(gate.offer(request, sign));
    assert.equal(state.signatures, 0);
  }
});
test("a padded Sepolia approval at 4 gwei leaves the entire cancellation reserve", async () => {
  const limit = parseEther("0.0016");
  const { gate, request, wallet, state, sign, approve, audit, publication, transaction } = setup(limit);
  const checkOffer = wallet.allows;
  wallet.allows = () => {};
  state.base = 1_500_000_000n;
  Object.assign(approve.transactionPayload, { gas: toHex(155_459n), maxFeePerGas: toHex(4_000_000_000n) });
  const raw = await account.signTransaction(checkedTransaction(approve, 0, limit));
  await gate.sign(approve, async () => raw);
  await gate.release(raw, async value => keccak256(value));
  const [reservation] = audit.attempts as { cost: bigint }[];
  assert.equal(reservation!.cost, 155_459n * 4_000_000_000n);
  assert.ok(limit - reservation!.cost >= cancellation);
  state.nonce++;
  wallet.allows = checkOffer;
  await gate.offer(request, sign);
  const trade = wallet.signed[0]!;
  gate.publish(publication(trade.signature));
  wallet.allows = onlyThe(() => ({ signer: account.address, trade }), cancels(token, true, SEPOLIA));
  const cancel = transaction(SEPOLIA.marketplace, cancelCall(account.address, trade));
  Object.assign(cancel.transactionPayload, { nonce: "0x1", gas: toHex(170_858n), maxFeePerGas: toHex(4_000_000_000n) });
  const signed = await account.signTransaction(checkedTransaction(cancel, 1, cancellation));
  await gate.sign(cancel, async () => signed);
  await gate.release(signed, async value => keccak256(value));
  await gate.finish();
  const total = (audit.attempts as { cost: bigint }[]).reduce((sum, tx) => sum + tx.cost, 0n);
  assert.equal(total, parseEther("0.001305268"));
  assert.ok(total < limit);
});

test("a fresh quote protects approval and offer, with or without an existing allowance", async () => {
  for (const stage of ["approval", "after approval", "already approved"]) {
    const { gate, request, wallet, state, sign, approve } = setup();
    const offerCheck = wallet.allows;
    const gwei = 1_000_000_000n;
    if (stage !== "already approved") {
      wallet.allows = () => {};
      Object.assign(approve.transactionPayload, { gas: toHex(165_000n), maxFeePerGas: toHex(4n * gwei) });
      if (stage === "approval") {
        state.base = 5n * gwei / 2n;
        await assert.rejects(gate.sign(approve, sign));
        assert.equal(state.signatures, 0);
        continue;
      }
      const raw = await account.signTransaction(checkedTransaction(approve, 0, parseEther("0.0016")));
      await gate.sign(approve, async () => raw);
      await gate.release(raw, async value => keccak256(value));
      state.nonce++;
      wallet.allows = offerCheck;
    }
    const fee = (stage === "already approved" ? 10n : 6n) * gwei;
    state.base = (fee - gwei) / 2n;
    assert.ok(170_000n * fee > parseEther(stage === "already approved" ? "0.0016" : "0.00094"));
    await assert.rejects(gate.offer(request, sign));
    assert.equal(state.signatures, 0);
  }
});

test("a rise above the ceiling after publication leaves the expiry for manual cancellation", async () => {
  const { gate, request, publication, wallet, state, sign, transaction, audit } = setup();
  state.base = 1_500_000_000n;
  await gate.offer(request, sign);
  const trade = wallet.signed[0]!;
  gate.publish(publication(trade.signature));
  wallet.allows = onlyThe(() => ({ signer: account.address, trade }), cancels(token, true, SEPOLIA));
  state.base++;
  await assert.rejects(gate.sign(transaction(SEPOLIA.marketplace, cancelCall(account.address, trade)), sign), /fee-limit/);
  await assert.rejects(gate.finish(), /cancellation-missing/);
  assert.equal(state.signatures, 1);
  assert.ok(audit.expires);
});

test("offer approvals and cancellations have fixed gas and fee caps", async () => {
  for (const cancel of [false, true]) for (const highFee of [false, true]) {
    const { gate, wallet, state, request, publication, approve, transaction, sign } = setup();
    if (cancel) {
      await gate.offer(request, sign);
      gate.publish(publication(wallet.signed[0]!.signature));
    }
    const body = cancel ? transaction(SEPOLIA.marketplace, cancelCall(account.address, wallet.signed[0]!)) : approve;
    wallet.allows = () => {};
    Object.assign(body.transactionPayload, { gas: toHex((cancel ? 200_000n : 165_000n) + (highFee ? 0n : 1n)),
      maxFeePerGas: toHex(highFee ? 4_000_000_001n : 1n) });
    await assert.rejects(gate.sign(body, sign));
    assert.equal(state.signatures, cancel ? 1 : 0);
  }
});

test("the domain, schema, asset and active step must still match after the ownership check", async () => {
  for (const trial of ["name", "version", "type", "extra", "asset", "step", "mainnet", "chain", "date"]) {
    const { gate, request, wallet, state, sign } = setup();
    const { typedData: data } = request;
    if (trial === "date") data.message.checks.expiration = String(maskEnd(7));
    if (trial === "name") data.domain.name += "other";
    if (trial === "version") data.domain.version = "2";
    if (trial === "extra") Object.assign(data.message, { other: true });
    if (trial === "type") data.types = { ...TYPES, Trade: [] } as never;
    if (trial === "asset") data.message.received[0]!.value = "7";
    if (trial === "step") wallet.beforeOffer = async () => { wallet.allows = () => {}; };
    if (trial === "mainnet") state.ok = false;
    if (trial === "chain") request.chainId++;
    await assert.rejects(gate.offer(request, sign));
    assert.equal(state.signatures, 0, trial);
  }
});
test("only the exact signed publication in its own step can leave once", async () => {
  const { gate, request, publication, wallet, sign } = setup();
  await gate.offer(request, sign);
  const body = publication(wallet.signed[0]!.signature);
  assert.throws(() => gate.publish({ ...body, sent: [{ ...body.sent[0], amount: "1" }] }));
  assert.throws(() => gate.publish({ ...body, checks: { ...body.checks, expiration: body.checks.expiration + 1000 } }));
  assert.throws(() => gate.publish({ ...body, other: true }));
  const step = wallet.allows;
  wallet.allows = () => {};
  assert.throws(() => gate.publish(body));
  wallet.allows = step;
  gate.publish(body);
  assert.throws(() => gate.publish(body));
  await assert.rejects(gate.finish());
});
test("teardown drains the separate release handler before reconciling receipts", async () => {
  const { wallet, gate, state, approve } = setup();
  wallet.allows = () => {};
  const raw = await account.signTransaction(checkedTransaction(approve, 0, cancellation));
  await gate.sign(approve, async () => raw);
  let started!: () => void, done!: () => void;
  const submitting = new Promise<void>(resolve => { started = resolve; });
  const reply = new Promise<void>(resolve => { done = resolve; });
  const handlers = emailHandlers();
  const release = handlers.track(gate.release(raw, async value => {
    started();
    await reply;
    return keccak256(value);
  }).then(() => {}));
  await submitting;
  const finish = handlers.drain().then(() => gate.finish());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.costs, 0);
  done();
  await Promise.all([release, finish]);
  assert.equal(state.costs, 1);
});
test("a missing report fee is reconciled from the exact successful cancellation receipt and contract state", async () => {
  for (const trial of ["pass", "unreleased", "reverted", "open", "mainnet"]) {
    const { gate, request, publication, wallet, state, sign, transaction } = setup();
    await gate.offer(request, sign);
    const trade = wallet.signed[0]!;
    gate.publish(publication(trade.signature));
    wallet.allows = onlyThe(() => ({ signer: account.address, trade }), cancels(token, true, SEPOLIA));
    const body = transaction(SEPOLIA.marketplace, cancelCall(account.address, trade));
    const raw = await account.signTransaction(checkedTransaction(body, 0, cancellation));
    if (trial === "mainnet") {
      state.ok = false;
      await assert.rejects(gate.sign(body, sign));
      assert.equal(state.signatures, 1);
      continue;
    }
    await gate.sign(body, async () => raw);
    assert.equal(state.checks, 2);
    if (trial !== "unreleased") await gate.release(raw, async raw => keccak256(raw));
    if (trial === "reverted") state.status = "reverted";
    if (trial === "open") state.cancelled = false;
    if (trial === "pass") {
      assert.equal(state.costs, 0);
      await gate.finish();
      assert.equal(state.costs, 1);
    } else await assert.rejects(gate.finish());
  }
});
