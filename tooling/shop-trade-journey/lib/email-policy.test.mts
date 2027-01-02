import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, erc721Abi, hashTypedData, keccak256, parseAbi, parseEther, toHex, zeroAddress, zeroHash, type Hex } from "viem";
import { openActor } from "./actor.mts";
import { SEPOLIA_LAND, SEPOLIA_RENTALS } from "./contracts.mts";
import { cancelCall } from "./direct.mts";
import { CLAIM, RENT, cancellation } from "./email-budget.mts";
import { rentalRun, type RentalRun } from "./email-rental.mts";
import { checkedTransaction, emailHandlers, guardEmail, emailDiagnostics, offerAllowance, protectEmail, refusedRead, simulateOfferAllowance } from "./email-gate.mts";
import type { EmailAudit } from "./email-funds.mts";
import { initiate, complete } from "./email-login.mts";
import { SEPOLIA } from "./places.mts";
import { TYPES } from "./staged.mts";
import { maskEnd, signs, onlyThe, cancels, letsSell, rentalEnds, rentsOut, stopsRenting, claimsBack } from "./stops.mts";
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
const listing = (price = "1", salted = 1, days: 7 | 30 = 30) => {
  const effective = Date.now();
  const expiration = maskEnd(days);
  const value = String(parseEther(price));
  const checks = { uses: "1", expiration: String(expiration), effective: String(Math.floor(effective / 1000)), salt: toHex(salted, { size: 32 }),
    contractSignatureIndex: "0", signerSignatureIndex: "0", allowedRoot: zeroHash, externalChecks: [] };
  const typedData = {
    domain: { name: SEPOLIA.signsAs, version: "1.0.0", verifyingContract: SEPOLIA.marketplace, salt: toHex(chainId, { size: 32 }) },
    types: TYPES, primaryType: "Trade", message: { checks,
      sent: [{ assetType: "3", contractAddress: token.contract, value: token.tokenId, extra: "0x" }],
      received: [{ assetType: "1", contractAddress: SEPOLIA.mana, value, extra: "0x", beneficiary: signer }],
    },
  };
  const publication = (signature: Hex) => ({
    signer, signature, chainId, network: "ETHEREUM", type: "public_nft_order",
    checks: { ...checks, uses: 1, effective, expiration: expiration * 1000, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x" },
    sent: [{ assetType: 3, contractAddress: token.contract, tokenId: token.tokenId, extra: "" }],
    received: [{ assetType: 1, contractAddress: SEPOLIA.mana, amount: value, extra: "", beneficiary: signer }],
  });
  return { request: { kind: "typedData", from: signer, token: "session", typedData, chainId }, publication };
};

const sale = (caseId: "UC-26d" | "UC-26e" = "UC-26d", budget = parseEther(caseId === "UC-26e" ? "0.0024" : "0.0016")) => {
  const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA_LAND, SEPOLIA.marketplace], holds: false });
  const state = { signatures: 0, nonce: 0, owner: account.address as string, index: 0n, cancelled: new Set<Hex>(), bought: new Set<Hex>(), base: 1n };
  const chain = {
    request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", toHex(state.base)] } : toHex(1_000_000_000n),
    readContract: async ({ functionName, args }: { functionName: string; args?: [Hex] }) => functionName === "cancelledSignatures" ? state.cancelled.has(args![0])
      : functionName === "signatureUses" ? BigInt(state.bought.has(args![0])) : functionName === "ownerOf" ? state.owner : state.index,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ transactionHash: hash, from: account.address, gasUsed: 2n, effectiveGasPrice: 3n, status: "success" }),
  };
  const audit: EmailAudit = { attempts: [] };
  const gate = guardEmail(wallet, { audit, nonce: 0, budget, chain: chain as never, caseId, land: token.tokenId, pending: async () => state.nonce,
    mainnets: async () => {}, lag: { ms: 0, every: 0 } });
  const key = (typedData: object) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [account.address, hashTypedData(typedData as never)]));
  const list = async (made = listing(), price = "1") => {
    wallet.allows = signs("listing", token, price, SEPOLIA);
    await gate.offer(made.request, async () => { state.signatures++; return account.signTypedData(made.request.typedData as never); });
    gate.publish(made.publication(wallet.signed.at(-1)!.signature));
  };
  const send = async (to: Hex, data: Hex, gas = 170_000n, fee = 256n) => {
    const body = { transactionPayload: { type: 2, to, data, nonce: toHex(state.nonce), chainId: toHex(chainId), value: "0x0", gas: toHex(gas), maxFeePerGas: toHex(fee), maxPriorityFeePerGas: "0x1" } };
    const raw = await account.signTransaction(checkedTransaction(body, state.nonce, budget));
    await gate.sign(body, async () => { state.signatures++; return raw; });
    await gate.release(raw, async value => keccak256(value));
    state.nonce++;
  };
  const allow = (gas?: bigint, fee?: bigint) => {
    wallet.allows = letsSell(SEPOLIA_LAND, true, SEPOLIA.marketplace, SEPOLIA);
    return send(SEPOLIA_LAND, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [SEPOLIA.marketplace, true] }), gas, fee);
  };
  const cancel = async (trade = wallet.signed.at(-1)!, mined = true) => {
    wallet.allows = onlyThe(() => ({ signer: account.address, trade: wallet.signed.at(-1)! }), cancels(token, true, SEPOLIA));
    await send(SEPOLIA.marketplace, cancelCall(account.address, trade));
    if (mined) state.cancelled.add(key({ domain: listing().request.typedData.domain, types: TYPES, primaryType: "Trade", message: trade.message }));
  };
  return { gate, wallet, state, audit, list, allow, cancel, send, key };
};

test("a dry LAND sale is compared whole at each of its case's prices, and never forwarded", async () => {
  for (const [caseId, price, land, ok] of [["UC-26d", "1", "6", true], ["UC-26e", "1.5", "6", true], ["UC-26d", "1.5", "6", false],
    ["UC-26d", "1", "7", false], ["UC-26d", "1", undefined, false]] as const) {
    const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA.marketplace], holds: true });
    wallet.allows = signs("listing", token, price, SEPOLIA);
    const frame = {};
    let handler!: (route: unknown) => Promise<void>;
    const context = { route: async (_: string, f: typeof handler) => { handler = f; } };
    const cut: string[] = [];
    const chain = { readContract: async ({ functionName }: { functionName: string }) => functionName === "ownerOf" ? account.address : 0n };
    await protectEmail(context as never, { mainFrame: () => frame, url: () => origin + "/shop" } as never, origin, wallet, cut,
      { nonce: 0, pending: async () => 0, chain: chain as never, budget: 0n, rpc: "", diagnostics: emailDiagnostics(), dry: true, caseId, ...(land ? { land } : {}) });
    let forwarded = 0;
    await handler({
      request: () => ({ method: () => "POST", url: () => origin + "/internal/thirdweb-sign", frame: () => frame,
        resourceType: () => "fetch", isNavigationRequest: () => false, postData: () => JSON.stringify(listing(price).request) }),
      fetch: async () => { forwarded++; }, fallback: async () => { forwarded++; }, abort: async () => {}, fulfill: async () => {},
    });
    assert.equal(forwarded, 0);
    assert.deepEqual(wallet.signed, []);
    assert.equal(wallet.wanted.filter(x => x.declined).length, Number(ok));
    assert.equal(cut.length, Number(!ok));
  }
});

test("a LAND sale is signed once, sent as signed and cancelled before the case can pass", async () => {
  for (const allowed of [true, false]) {
    const { gate, state, audit, list, allow, cancel } = sale();
    if (!allowed) await allow();
    await list();
    assert.equal(audit.listing?.price, "1");
    assert.equal(await audit.listing!.state(), "open");
    await assert.rejects(list(listing("1", 2)), /email-offer-unexpected/);
    await assert.rejects(allow());
    await cancel();
    await assert.rejects(cancel(), /email-call-unexpected/);
    await assert.rejects(list(listing("1", 2)), /email-offer-unexpected/);
    await gate.finish();
    assert.equal(audit.listing, undefined);
    assert.equal(state.signatures, allowed ? 2 : 3);
  }
});

test("a second price is signed only once the chain shows the first listing cancelled", async () => {
  const { gate, state, audit, list, allow, cancel, wallet, key } = sale("UC-26e");
  await allow(200_000n, 4_000_000_000n);
  await list();
  const second = listing("1.5", 2);
  await assert.rejects(list(second, "1.5"), /email-offer-unexpected/);
  const first = wallet.signed[0]!;
  await cancel(first, false);
  await assert.rejects(list(second, "1.5"), /email-offer-still-open/);
  assert.equal(await audit.listing!.state(), "open");
  // A cancellation read by the signature alone is not this listing's.
  state.cancelled.add(keccak256(first.signature));
  await assert.rejects(list(second, "1.5"), /email-offer-still-open/);
  state.cancelled.add(key({ domain: second.request.typedData.domain, types: TYPES, primaryType: "Trade", message: first.message }));
  const signatures = state.signatures;
  await assert.rejects(list(listing("1", 3)), /email-offer-mismatch/);
  assert.equal(state.signatures, signatures);
  await list(second, "1.5");
  assert.equal(audit.listing?.price, "1.5");
  await assert.rejects(cancel(first));
  await cancel();
  await gate.finish();
  assert.equal(wallet.sent.length, 3);
});

test("a listing that nobody cancelled fails the end of the case", async () => {
  const { gate, audit, list } = sale();
  await list();
  await assert.rejects(gate.finish(), /email-cancellation-missing/);
  assert.equal(await audit.listing!.state(), "open");
});

test("a listing that was bought is told apart from one left open", async () => {
  for (const end of ["bought", "open"]) {
    const { gate, state, audit, list, cancel, wallet, key } = sale();
    await list();
    await cancel(undefined, false);
    const { message } = wallet.signed[0]!;
    if (end === "bought") state.bought.add(key({ domain: listing().request.typedData.domain, types: TYPES, primaryType: "Trade", message }));
    await assert.rejects(gate.finish(), end === "bought" ? /email-listing-bought/ : /email-offer-still-open/);
    assert.equal(await audit.listing!.state(), end);
  }
});

test("any other term of a LAND sale stops before signing", async () => {
  const wrong: Record<string, (made: ReturnType<typeof listing>, at: ReturnType<typeof sale>) => unknown> = {
    name: ({ request: r }) => { r.typedData.domain.name += "other"; },
    contract: ({ request: r }) => { r.typedData.domain.verifyingContract = SEPOLIA.mana as never; },
    chain: ({ request: r }) => { r.chainId++; },
    land: ({ request: r }) => { r.typedData.message.sent[0]!.value = "7"; },
    "another contract": ({ request: r }) => { r.typedData.message.sent[0]!.contractAddress = SEPOLIA.mana as never; },
    "two lands": ({ request: r }) => { r.typedData.message.sent.push({ ...r.typedData.message.sent[0]!, value: "7" }); },
    price: ({ request: r }) => { r.typedData.message.received[0]!.value = "1"; },
    "no price": ({ request: r }) => { r.typedData.message.received = []; },
    beneficiary: ({ request: r }) => { r.typedData.message.received[0]!.beneficiary = SEPOLIA.mana.toLowerCase(); },
    uses: ({ request: r }) => { r.typedData.message.checks.uses = "2"; },
    salt: ({ request: r }) => { r.typedData.message.checks.salt = zeroHash; },
    root: ({ request: r }) => { r.typedData.message.checks.allowedRoot = toHex(1, { size: 32 }) as never; },
    condition: ({ request: r }) => { r.typedData.message.checks.externalChecks = [{}] as never; },
    later: ({ request: r }) => { r.typedData.message.checks.effective = String(Math.floor(Date.now() / 1000) + 30); },
    extra: ({ request: r }) => { Object.assign(r.typedData.message, { other: true }); },
    index: (_, { state }) => { state.index = 1n; },
    owner: (_, { state }) => { state.owner = SEPOLIA.mana; },
    fee: (_, { state }) => { state.base = 1_500_000_001n; },
  };
  for (const [name, change] of Object.entries(wrong)) {
    const at = sale();
    const made = listing();
    change(made, at);
    at.wallet.allows = () => {};
    await assert.rejects(at.gate.offer(made.request, async () => { at.state.signatures++; return "0x01"; }), Error, name);
    assert.equal(at.state.signatures, 0, name);
  }
  const short = sale();
  short.wallet.allows = () => {};
  await assert.rejects(short.gate.offer(listing("1", 1, 7).request, async () => { short.state.signatures++; return "0x01"; }), /email-offer-mismatch/);
  assert.equal(short.state.signatures, 0);
});

test("only the signed sale reaches the Shop, and the budget keeps every cancellation paid", async () => {
  const { gate, wallet, state } = sale();
  const made = listing();
  wallet.allows = signs("listing", token, "1", SEPOLIA);
  await gate.offer(made.request, async () => { state.signatures++; return account.signTypedData(made.request.typedData as never); });
  const body = made.publication(wallet.signed[0]!.signature);
  for (const change of [{ type: "bid" }, { other: true }, { signature: "0x01" }, { received: [{ ...body.received[0], amount: "1" }] }, { sent: [{ ...body.sent[0], tokenId: "7" }] }])
    assert.throws(() => gate.publish({ ...body, ...change }));
  gate.publish(body);
  for (const [id, cancellations] of [["UC-26d", 1n], ["UC-26e", 2n]] as const) {
    const short = sale(id, cancellations * cancellation - 1n);
    await assert.rejects(short.list(), /email-offer-unexpected/);
    await assert.rejects(short.allow());
    assert.equal(short.state.signatures, 0);
    await sale(id, cancellations * cancellation).list();
    const tight = sale(id, cancellations * cancellation + 200_000n * 4_000_000_000n - 1n);
    await assert.rejects(tight.allow(), /email-offer-budget/);
    await assert.rejects(sale(id).allow(200_001n), /email-offer-budget/);
    await sale(id).allow(200_000n, 4_000_000_000n);
  }
});

const periods = [{ days: 1, perDay: "1" }, { days: 7, perDay: "1" }];
const rental = (days = ["1", "7"]) => {
  const word = (name: string) => ({ name, type: "uint256" });
  const expiration = rentalEnds(Date.now());
  const day = String(parseEther("1"));
  const typedData = {
    domain: { name: "Rentals", version: "1", chainId, verifyingContract: SEPOLIA_RENTALS },
    types: { Listing: [{ name: "signer", type: "address" }, { name: "contractAddress", type: "address" }, word("tokenId"), word("expiration"), { name: "indexes", type: "uint256[3]" },
      { name: "pricePerDay", type: "uint256[]" }, { name: "maxDays", type: "uint256[]" }, { name: "minDays", type: "uint256[]" }, { name: "target", type: "address" }] },
    primaryType: "Listing",
    message: { signer, contractAddress: token.contract, tokenId: token.tokenId, expiration: String(expiration), indexes: ["3", "4", "5"],
      pricePerDay: days.map(() => day), maxDays: [...days], minDays: [...days], target: zeroAddress as string },
  };
  const publication = (signature: Hex) => ({
    network: "ETHEREUM", chainId, expiration: expiration * 1000, contractAddress: token.contract, tokenId: token.tokenId, nonces: ["3", "4", "5"],
    periods: days.map(Number).map(n => ({ minDays: n, maxDays: n, pricePerDay: day })), rentalContractAddress: SEPOLIA_RENTALS, signature, target: zeroAddress,
  });
  return { request: { kind: "typedData", from: signer, token: "session", typedData, chainId }, publication };
};
const rentals = parseAbi(["function claim(address[], uint256[])", "function bumpAssetIndex(address, uint256)", "function bumpSignerIndex()", "function bumpContractIndex()"]);

const rent = (budget = parseEther("0.0016"), caseId = "UC-28d", lag = { ms: 0, every: 0 }, run?: RentalRun) => {
  const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA_LAND, SEPOLIA_RENTALS], holds: false });
  const state = { signatures: 0, nonce: 0, owner: account.address as string, lessor: zeroAddress as string, end: 0n, contract: 3n, signer: 4n, index: 5n, base: 1n, block: 9n, behind: 0, reads: [] as string[] };
  const chain = {
    request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", toHex(state.base)] } : toHex(1_000_000_000n),
    getBlock: async () => ({ number: ++state.block, timestamp: 1_000n }),
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      if (blockNumber !== undefined) {
        assert.equal(blockNumber, state.block);
        state.reads.push(functionName);
        if (state.behind) { state.behind--; throw new Error("block not found"); }
      }
      return functionName === "ownerOf" ? state.owner : functionName === "getRental" ? [state.lessor, SEPOLIA.mana, state.end]
      : functionName === "getContractIndex" ? state.contract : functionName === "getSignerIndex" ? state.signer : state.index;
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ transactionHash: hash, from: account.address, gasUsed: 2n, effectiveGasPrice: 3n, status: "success" }),
  };
  const audit: EmailAudit = { attempts: [] };
  const gate = guardEmail(wallet, { audit, nonce: 0, budget, chain: chain as never, caseId, land: token.tokenId, pending: async () => state.nonce,
    mainnets: async () => {}, lag, ...(run ? { rental: run } : {}) });
  const sign = async (made = rental(caseId === RENT ? ["1"] : undefined)) => {
    wallet.allows = rentsOut(token, caseId === RENT ? periods.slice(0, 1) : periods);
    await gate.offer(made.request, async () => { state.signatures++; return account.signTypedData(made.request.typedData as never); });
    return made.publication(wallet.rentals.at(-1)!.signature!);
  };
  const list = async () => gate.publish(await sign());
  const send = async (to: Hex, data: Hex, gas = 50_000n, fee = 256n) => {
    const body = { transactionPayload: { type: 2, to, data, nonce: toHex(state.nonce), chainId: toHex(chainId), value: "0x0", gas: toHex(gas), maxFeePerGas: toHex(fee), maxPriorityFeePerGas: "0x1" } };
    const raw = await account.signTransaction(checkedTransaction(body, state.nonce, budget));
    await gate.sign(body, async () => { state.signatures++; return raw; });
    await gate.release(raw, async value => keccak256(value));
    state.nonce++;
  };
  const allow = (gas?: bigint, fee?: bigint, spender: Hex = SEPOLIA_RENTALS) => {
    wallet.allows = letsSell(SEPOLIA_LAND, true, SEPOLIA_RENTALS, SEPOLIA);
    return send(SEPOLIA_LAND, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [spender, true] }), gas, fee);
  };
  const remove = async (id = token.tokenId, gas?: bigint) => {
    wallet.allows = stopsRenting(token);
    await send(SEPOLIA_RENTALS, encodeFunctionData({ abi: rentals, functionName: "bumpAssetIndex", args: [SEPOLIA_LAND, BigInt(id)] }), gas);
  };
  const claim = async (args: [Hex[], bigint[]] = [[SEPOLIA_LAND], [BigInt(token.tokenId)]], gas?: bigint) => {
    wallet.allows = claimsBack(token);
    await send(SEPOLIA_RENTALS, encodeFunctionData({ abi: rentals, functionName: "claim", args }), gas);
  };
  return { gate, wallet, state, chain, audit, sign, list, allow, remove, send, claim };
};

test("a dry rental listing is compared whole, and never forwarded", async () => {
  for (const [caseId, land, days, ok] of [["UC-28d", "6", ["1", "7"], true], ["UC-28e", "6", ["1", "7"], true], ["UC-28d", "7", ["1", "7"], false], ["UC-28d", undefined, ["1", "7"], false], ["UC-28d", "6", ["1", "8"], false]] as const) {
    const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA_RENTALS], holds: true });
    wallet.allows = () => {};
    const { request } = rental();
    request.typedData.message.maxDays = [...days];
    const frame = {};
    let handler!: (route: unknown) => Promise<void>;
    const context = { route: async (_: string, f: typeof handler) => { handler = f; } };
    const cut: string[] = [];
    const indexes: Record<string, unknown> = { ownerOf: account.address, getContractIndex: 3n, getSignerIndex: 4n, getAssetIndex: 5n };
    await protectEmail(context as never, { mainFrame: () => frame, url: () => origin + "/shop" } as never, origin, wallet, cut,
      { nonce: 0, pending: async () => 0, chain: { readContract: async ({ functionName }: { functionName: string }) => indexes[functionName] } as never, budget: 0n, rpc: "", diagnostics: emailDiagnostics(), dry: true, caseId, ...(land ? { land } : {}) });
    let forwarded = 0;
    await handler({
      request: () => ({ method: () => "POST", url: () => origin + "/internal/thirdweb-sign", frame: () => frame,
        resourceType: () => "fetch", isNavigationRequest: () => false, postData: () => JSON.stringify(request) }),
      fetch: async () => { forwarded++; }, fallback: async () => { forwarded++; }, abort: async () => {}, fulfill: async () => {},
    });
    assert.equal(forwarded, 0);
    assert.deepEqual(wallet.rentals, []);
    assert.equal(wallet.wanted.filter(x => x.declined).length, Number(ok));
    assert.equal(cut.length, Number(!ok));
  }
});

test("a rental is listed once and taken down by this LAND's own call before the case can pass", async () => {
  for (const caseId of ["UC-28d", "UC-28e"]) for (const allowed of [true, false]) {
    const { gate, state, audit, list, allow, remove, wallet } = rent(undefined, caseId);
    await assert.rejects(remove(), /email-call-unexpected/);
    await assert.rejects(allow(undefined, undefined, SEPOLIA.marketplace));
    if (!allowed) await allow(200_000n, 4_000_000_000n);
    await list();
    assert.equal(audit.listing?.rent, true);
    assert.equal(await audit.listing!.state(), "open");
    await assert.rejects(list(), /email-offer-unexpected/);
    await assert.rejects(allow());
    await assert.rejects(gate.finish(), /email-cancellation-missing/);
    assert.equal(state.signatures, allowed ? 1 : 2);
    assert.equal(wallet.rentals.length, 1);
  }
  for (const allowed of [true, false]) {
    const { gate, state, audit, list, allow, remove, send, wallet } = rent();
    if (!allowed) await allow();
    await list();
    const before = state.signatures;
    await assert.rejects(remove("7"));
    for (const functionName of ["bumpSignerIndex", "bumpContractIndex"] as const) {
      wallet.allows = () => {};
      const body = { transactionPayload: { type: 2, to: SEPOLIA_RENTALS, data: encodeFunctionData({ abi: rentals, functionName }), nonce: toHex(state.nonce), chainId: toHex(chainId), value: "0x0",
        gas: "0x10000", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1" } };
      await assert.rejects(gate.sign(body, async () => { state.signatures++; return "0x01"; }), /not found on ABI/, functionName);
    }
    wallet.allows = () => {};
    await assert.rejects(send(SEPOLIA_LAND, encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [SEPOLIA_RENTALS, false] })), /email-call-unexpected/);
    await assert.rejects(remove(undefined, 200_001n), /email-offer-budget/);
    assert.equal(state.signatures, before);
    await remove();
    state.index++;
    await assert.rejects(remove(), /email-call-unexpected/);
    await gate.finish();
    assert.equal(audit.listing, undefined);
  }
});

test("a rented LAND is told apart from a listing taken down, although both raise the index", async () => {
  for (const [end, change] of [
    ["open", {}], ["rented", { owner: SEPOLIA_RENTALS, index: 6n }], ["rented", { owner: SEPOLIA_RENTALS }], ["rented", { lessor: account.address, end: 1_001n, index: 6n }],
    ["cancelled", { lessor: account.address, end: 1_000n, index: 6n }], ["cancelled", { lessor: SEPOLIA.mana, end: 1_001n, index: 6n }],
    ["unknown", { owner: SEPOLIA.mana, index: 6n }], ["unknown", { index: 4n }],
  ] as const) {
    const { gate, state, audit, list, remove } = rent();
    await list();
    await remove();
    Object.assign(state, change);
    const { listing } = audit;
    if (end === "unknown") await assert.rejects(listing!.state(), /email-sale-owner/);
    else assert.equal(await listing!.state(), end);
    if (end === "cancelled") await gate.finish();
    else await assert.rejects(gate.finish(), { open: /email-offer-still-open/, rented: /email-listing-rented/, unknown: /email-sale-owner/ }[end]);
  }
});

test("the end of a rental is read at one block, and waits for a node that doesn't have it yet", async () => {
  const removed = async (lag?: { ms: number; every: number }) => {
    const at = rent(undefined, undefined, lag);
    await at.list();
    await at.remove();
    return at;
  };
  const { gate, state } = await removed({ ms: 5_000, every: 0 });
  state.index++;
  state.behind = 1;
  await gate.finish();
  assert.deepEqual(state.reads.toSorted(), ["getAssetIndex", "getAssetIndex", "getRental", "getRental", "ownerOf", "ownerOf"]);
  for (const [change, reason] of [[{ owner: SEPOLIA.mana }, /email-sale-owner/], [{ owner: SEPOLIA_RENTALS }, /email-listing-rented/]] as const) {
    const at = await removed({ ms: 5_000, every: 0 });
    Object.assign(at.state, change);
    await assert.rejects(at.gate.finish(), reason);
    assert.equal(at.state.reads.length, 3);
  }
  const late = await removed();
  late.state.behind = 99;
  await assert.rejects(late.gate.finish(), /block not found/);
});

test("any other term of a rental stops before signing", async () => {
  type Made = ReturnType<typeof rental>;
  const m = (change: (message: Made["request"]["typedData"]["message"]) => unknown) => ({ request }: Made) => { change(request.typedData.message); };
  const wrong: Record<string, (made: Made, at: ReturnType<typeof rent>) => unknown> = {
    name: ({ request: r }) => { r.typedData.domain.name = "Other"; },
    contract: ({ request: r }) => { r.typedData.domain.verifyingContract = SEPOLIA.marketplace as never; },
    chain: ({ request: r }) => { r.chainId++; },
    type: ({ request: r }) => { r.typedData.types.Listing.reverse(); },
    land: m(x => { x.tokenId = "7"; }), "another contract": m(x => { x.contractAddress = SEPOLIA.mana as never; }), signer: m(x => { x.signer = SEPOLIA.mana.toLowerCase() as never; }),
    price: m(x => { x.pricePerDay[1] = "1"; }), "a third period": m(x => { x.pricePerDay.push("1"); x.minDays.push("9"); x.maxDays.push("9"); }),
    "an open period": m(x => { x.minDays[1] = "2"; }), order: m(x => { x.minDays.reverse(); x.maxDays.reverse(); }), "one period": m(x => { x.pricePerDay.pop(); x.minDays.pop(); x.maxDays.pop(); }),
    "one tenant": m(x => { x.target = SEPOLIA.mana; }), expiry: m(x => { x.expiration = String(Number(x.expiration) + 86_400); }),
    "no indexes": m(x => { delete (x as { indexes?: unknown }).indexes; }), "two indexes": m(x => { x.indexes.pop(); }), extra: m(x => { Object.assign(x, { other: true }); }),
    "contract index": (_, { state }) => { state.contract++; }, "signer index": (_, { state }) => { state.signer++; }, "asset index": (_, { state }) => { state.index++; },
    owner: (_, { state }) => { state.owner = SEPOLIA_RENTALS; }, fee: (_, { state }) => { state.base = 1_500_000_001n; },
  };
  for (const [name, change] of Object.entries(wrong)) {
    const at = rent();
    const made = rental();
    change(made, at);
    at.wallet.allows = () => {};
    await assert.rejects(at.gate.offer(made.request, async () => { at.state.signatures++; return "0x01"; }), Error, name);
    assert.equal(at.state.signatures, 0, name);
  }
  // A sale's typed data is not a rental's, and the other way round.
  for (const at of [rent(), sale()]) {
    at.wallet.allows = () => {};
    await assert.rejects(at.gate.offer(("remove" in at ? listing() : rental()).request, async () => { at.state.signatures++; return "0x01"; }));
    assert.equal(at.state.signatures, 0);
  }
});

test("only the signed rental reaches the Shop, and the budget keeps its removal paid", async () => {
  const { gate, sign } = rent();
  const body = await sign();
  for (const change of [{ other: true }, { signature: "0x01" }, { target: SEPOLIA.mana }, { nonces: ["3", "4", "6"] }, { tokenId: "7" }, { rentalContractAddress: SEPOLIA.marketplace },
    { expiration: body.expiration + 1 }, { periods: body.periods.slice(1) }, { periods: [{ ...body.periods[0], pricePerDay: "1" }, body.periods[1]] }])
    assert.throws(() => gate.publish({ ...body, ...change }));
  gate.publish(body);
  assert.throws(() => gate.publish(body));
  const short = rent(cancellation - 1n);
  await assert.rejects(short.list(), /email-offer-unexpected/);
  assert.equal(short.state.signatures, 0);
  await rent(cancellation).list();
  await assert.rejects(rent(cancellation + 200_000n * 4_000_000_000n - 1n).allow(), /email-offer-budget/);
  await assert.rejects(rent().allow(200_001n), /email-offer-budget/);
});

/** B's side of the rent: its wallet, and what the chain says once it paid. */
const taken = (at: ReturnType<typeof rent>, run: RentalRun, change: { tenant?: Hex; end?: bigint; sends?: boolean } = {}) => {
  const b = { address: change.tenant ?? SEPOLIA.marketplace, sent: [] as Hex[], submissions: 0, lost: 0 };
  const hash = keccak256("0x0b");
  run.watch(b as never);
  run.asked();
  if (change.sends === false) return;
  b.submissions++;
  b.sent.push(hash);
  const transfer = (to: Hex, value: bigint) => ({ address: SEPOLIA.mana, data: encodeAbiParameters([{ type: "uint256" }], [value]),
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: SEPOLIA.marketplace as Hex, to } }) });
  const mine = at.chain.getTransactionReceipt;
  const reads: Record<string, unknown> = { ownerOf: SEPOLIA_RENTALS, updateOperator: SEPOLIA.marketplace, getRental: [account.address, SEPOLIA.marketplace, change.end ?? 87_400n], getFee: 25_000n, getFeeCollector: SEPOLIA.mana, allowance: 0n };
  Object.assign(at.chain, {
    getTransactionReceipt: async (q: { hash: Hex }) => q.hash === hash ? { status: "success", from: SEPOLIA.marketplace, to: SEPOLIA_RENTALS, blockNumber: 30n, logs: [transfer(account.address, parseEther("0.975")), transfer(SEPOLIA.mana as Hex, parseEther("0.025"))] } : mine(q),
    readContract: async ({ functionName }: { functionName: string }) => reads[functionName],
  });
};

test("the rent of UC-30c is listed for one day only, and ends with B's rental or with its removal", async () => {
  const start = async () => {
    const run = rentalRun();
    const at = rent(undefined, RENT, undefined, run);
    await at.list();
    return { at, run };
  };
  const week = rent(undefined, RENT, undefined, rentalRun());
  await assert.rejects(week.sign(rental()));
  assert.equal(week.state.signatures, 0);
  const passes = await start();
  assert.ok(passes.at.audit.listing);
  taken(passes.at, passes.run);
  await passes.at.gate.finish();
  assert.equal(passes.at.audit.listing, undefined);
  for (const [change, why] of [[{ end: 87_401n }, /email-rent-end/], [{ tenant: SEPOLIA.mana as Hex }, /email-rent-failed/], [{ sends: false }, /email-cancellation-missing/]] as const) {
    const { at, run } = await start();
    taken(at, run, change);
    await assert.rejects(at.gate.finish(), why);
    assert.ok(at.audit.listing);
  }
  const unrented = await start();
  await unrented.at.remove();
  unrented.at.state.index++;
  await unrented.at.gate.finish();
  // B's rent was sent and came to nothing: the removal ends it. If B does hold the LAND, the removal is no good end.
  const failed = await start();
  await failed.at.remove();
  failed.run.watch({ address: SEPOLIA.marketplace, sent: [], submissions: 0, lost: 0 } as never);
  failed.run.asked();
  failed.run.watch({ address: SEPOLIA.marketplace, sent: [], submissions: 1, lost: 0 } as never);
  failed.at.state.index++;
  await failed.at.gate.finish();
  const both = await start();
  await both.at.remove();
  taken(both.at, both.run);
  await assert.rejects(both.at.gate.finish(), /email-listing-rented/);
});

test("the claim of UC-30c sends one claim of exactly this LAND, and nothing else", async () => {
  const start = () => rent(parseEther("0.0026"), CLAIM, undefined, rentalRun("00000000-0000-4000-8000-000000000001"));
  for (const go of [(at: ReturnType<typeof start>) => at.claim([[SEPOLIA_LAND], [7n]]), at => at.claim([[SEPOLIA_LAND, SEPOLIA_LAND], [6n, 6n]]), at => at.claim([[SEPOLIA.mana as Hex], [6n]]), at => at.claim([[], []]),
    at => at.remove(), at => at.allow(), at => at.sign()] as ((at: ReturnType<typeof start>) => Promise<unknown>)[]) {
    const at = start();
    await assert.rejects(go(at));
    assert.equal(at.state.signatures, 0);
  }
  await assert.rejects(start().claim(undefined, 650_001n), /email-payment-gas/);
  const at = start();
  await at.claim(undefined, 650_000n);
  await assert.rejects(at.claim(), /email-call-unexpected/);
  await at.gate.finish();
});

test("the page may ask about its rental listing again only once the run has sent its removal", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const open = async (caseId = "UC-28d", answer: object = { ok: true, data: { id } }) => {
    const wallet = testnetWallet({ chainId, address: account.address, allowedTo: [SEPOLIA_LAND, SEPOLIA_RENTALS], holds: false });
    const frame = {};
    let handler!: (route: unknown) => Promise<void>;
    const context = { route: async (_: string, f: typeof handler) => { handler = f; } };
    const cut: string[] = [];
    const audit: EmailAudit = { attempts: [] };
    const values: Record<string, unknown> = { ownerOf: account.address, getContractIndex: 3n, getSignerIndex: 4n, getAssetIndex: 5n };
    const chain = {
      request: async ({ method }: { method: string }) => method === "eth_feeHistory" ? { baseFeePerGas: ["0x1", "0x1"] } : toHex(1_000_000_000n),
      readContract: async ({ functionName }: { functionName: string }) => values[functionName],
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ transactionHash: hash, from: account.address, gasUsed: 2n, effectiveGasPrice: 3n, status: "success" }),
    };
    await protectEmail(context as never, { mainFrame: () => frame, url: () => origin + "/shop" } as never, origin, wallet, cut,
      { audit, nonce: 0, pending: async () => 0, mainnets: async () => {}, chain: chain as never, budget: parseEther("0.0016"), rpc: "https://node.example", caseId, land: token.tokenId, ...(caseId === CLAIM ? { rental: rentalRun(id) } : {}) });
    const ask = async (method: string, url: string, body?: unknown, reply?: unknown) => {
      const seen = { sent: [] as unknown[], aborted: 0, fulfilled: 0 };
      await handler({
        request: () => ({ method: () => method, url: () => url, frame: () => frame, resourceType: () => "fetch", isNavigationRequest: () => false,
          postData: () => body === undefined ? null : JSON.stringify(body), headers: () => ({}), allHeaders: async () => ({ authorization: "Bearer embedded-wallet-token:unit", "x-client-id": "unit" }) }),
        fetch: async (options: unknown) => { seen.sent.push(options); return { ok: () => true, status: () => 200, headers: () => ({}), json: async () => reply }; },
        fallback: async () => { seen.sent.push("fallback"); }, abort: async () => { seen.aborted++; }, fulfill: async () => { seen.fulfilled++; },
      });
      return seen;
    };
    const made = rental();
    const list = async () => {
      wallet.allows = rentsOut(token, periods);
      const signature = await account.signTypedData(made.request.typedData as never);
      assert.equal((await ask("POST", origin + "/internal/thirdweb-sign", made.request, { signature })).fulfilled, 1);
      assert.equal((await ask("POST", origin + "/shop-api/v1/rentals-listings", made.publication(signature), answer)).fulfilled, 1);
    };
    const patch = (of = id, body?: unknown, query = "") => ask("PATCH", `${origin}/shop-api/v1/rentals-listings/${of}${query}`, body, {});
    const remove = async (answered = true) => {
      const claims = caseId === CLAIM;
      wallet.allows = claims ? claimsBack(token) : stopsRenting(token);
      const enclave = "https://embedded-wallet.thirdweb.com/api/";
      await ask("GET", enclave + "2024-05-05/accounts", undefined, { wallets: [{ type: "enclave", address: account.address }] });
      const body = { transactionPayload: { type: 2, to: SEPOLIA_RENTALS, data: claims ? encodeFunctionData({ abi: rentals, functionName: "claim", args: [[SEPOLIA_LAND], [6n]] }) : encodeFunctionData({ abi: rentals, functionName: "bumpAssetIndex", args: [SEPOLIA_LAND, 6n] }), nonce: "0x0",
        chainId: toHex(chainId), value: "0x0", gas: "0x10000", maxFeePerGas: "0x100", maxPriorityFeePerGas: "0x1" } };
      const raw = await account.signTransaction(checkedTransaction(body, 0, parseEther("0.0016")));
      assert.equal((await ask("POST", enclave + "v1/enclave-wallet/sign-transaction", body, { signature: raw })).fulfilled, 1);
      if (!answered) return;
      const node = t.mock.method(globalThis, "fetch", async () => Response.json({ jsonrpc: "2.0", id: 1, result: keccak256(raw) }));
      assert.equal((await ask("POST", "https://rpc.decentraland.org/sepolia", { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] })).fulfilled, 1);
      node.mock.restore();
    };
    return { cut, audit, list, patch, remove };
  };
  const passes = await open();
  await passes.list();
  assert.equal(passes.audit.listing?.id, id);
  await passes.remove();
  for (let i = 0; i < 2; i++) {
    const { sent, fulfilled } = await passes.patch();
    assert.equal(fulfilled, 1);
    assert.deepEqual(sent, [{ maxRedirects: 0, maxRetries: 0 }]);
  }
  assert.deepEqual(passes.cut, []);
  const other = id.replace(/1$/, "2");
  for (const [what, args, when, answer] of [
    ["before the listing", [], "nothing"], ["while it is open", [], "listed"], ["signed but not sent", [], "signed"], ["another listing", [other], "removed"],
    ["with a body", [id, { status: "open" }], "removed"], ["with a query", [id, undefined, "?a=1"], "removed"], ["not an ID", ["all"], "removed"],
    ["an ID the Shop never gave", [], "removed", { ok: true }], ["another path", [id + "/x"], "removed"],
  ] as [string, Parameters<typeof passes.patch>, string, object?][]) {
    const at = await open("UC-28e", answer);
    if (when !== "nothing") await at.list();
    if (when === "signed" || when === "removed") await at.remove(when === "removed");
    assert.deepEqual(at.cut, [], what);
    const { sent, aborted } = await at.patch(...args);
    assert.deepEqual([sent, aborted, at.cut.length], [[], 1, 1], what);
  }
  const claimed = await open(CLAIM);
  await claimed.remove();
  assert.equal((await claimed.patch()).fulfilled, 1);
  assert.deepEqual(claimed.cut, []);
  for (const [args, when] of [[[], "nothing"], [[], "signed"], [[other], "sent"], [[id, { status: "open" }], "sent"], [[id, undefined, "?a=1"], "sent"]] as [Parameters<typeof passes.patch>, string][]) {
    const at = await open(CLAIM);
    if (when !== "nothing") await at.remove(when === "sent");
    assert.deepEqual(at.cut, []);
    assert.deepEqual([(await at.patch(...args)).sent, at.cut.length], [[], 1]);
  }
  for (const caseId of ["UC-26d", "UC-27d"]) {
    const at = await open(caseId);
    assert.deepEqual([(await at.patch()).sent, at.cut], [[], ["email-denied-deny"]]);
  }
});

test("a rental is sent with the last byte that the page gives its signature, and with nothing else changed", async () => {
  const ends = (signature: Hex, v: string) => (signature.slice(0, -2) + v) as Hex;
  const seen = new Set<string>();
  // Each index gives another signature, until both endings have come up.
  for (let index = 3; seen.size < 2; index++) {
    const made = rental();
    made.request.typedData.message.indexes[0] = String(index);
    const raw = await account.signTypedData(made.request.typedData as never);
    const full = raw.slice(-2);
    if (seen.has(full)) continue;
    seen.add(full);
    const [short, opposite] = full === "1b" ? ["00", "1c"] : ["01", "1b"];
    for (const signed of [ends(raw, short), raw]) {
      const { gate, wallet, state } = rent();
      state.contract = BigInt(index);
      wallet.allows = rentsOut(token, periods);
      await gate.offer(made.request, async () => signed);
      const post = (signature: Hex) => gate.publish({ ...made.publication(signature), nonces: [String(index), "4", "5"] });
      for (const wrong of [ends(raw, opposite), ends(raw, short), ("0x" + (raw[2] === "0" ? "1" : "0") + raw.slice(3)) as Hex]) assert.throws(() => post(wrong), /email-offer-mismatch/);
      post(raw);
    }
  }
});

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
