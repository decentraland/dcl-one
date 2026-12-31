import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { encodeFunctionData, keccak256, parseEther, toHex, zeroHash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CALLS } from "./asked.mts";
import { purchaseData } from "./cancelled-gate.mts";
import { rpcNodes } from "./funding.mts";
import { acceptanceSeed, localEndpoints } from "./local-acceptance.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { acceptsSeed, oneAcceptance } from "./polygon-local.mts";
import { envelope, type RelayState } from "./polygon-relay.mts";
import type { Context } from "./scenarios.mts";
import { TYPES } from "./staged.mts";
import { testnetWallet } from "./wallet.mts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const key = generatePrivateKey(), a = privateKeyToAccount(key).address;
const bidder = privateKeyToAccount(generatePrivateKey()), b = bidder.address;
const collection = toHex(4, { size: 20 }), payTo = toHex(5, { size: 20 });
const token = { contract: collection, tokenId: "1" };
const origin = "https://127.0.0.1:8000";
const checks = { uses: 1n, expiration: 10n, effective: 0n, salt: zeroHash, signerSignatureIndex: 0n,
  contractSignatureIndex: 0n, allowedRoot: zeroHash, externalChecks: [], allowedProof: [] };
const money = { assetType: 1n, contractAddress: AMOY.mana, value: parseEther("1"), extra: "0x" as Hex, beneficiary: a };
const received = [{ ...money, assetType: 3n, contractAddress: collection, value: 1n, beneficiary: b }];
const signature = await bidder.signTypedData({ domain: { name: AMOY.signsAs, version: "1.0.0", verifyingContract: AMOY.marketplace,
  salt: toHex(AMOY.chain.id, { size: 32 }) }, primaryType: "Trade", types: TYPES, message: { checks, sent: [money], received } });
const call = (payment = money, proof = signature) => encodeFunctionData({ abi: CALLS, functionName: "accept",
  args: [[{ signer: b, signature: proof, checks, sent: [payment], received }]] });

function fixture(t: TestContext) {
  const deny = digest(collection);
  const env: NodeJS.ProcessEnv = { E2E_LOCAL_DENY_WALLETS: deny, E2E_LOCAL_DENY_WALLETS_SHA256: digest(deny),
    E2E_REMOTE_ORIGIN: origin, E2E_LOCAL_SHOP: "1", E2E_LOCAL_RELAY: payTo,
    E2E_RPC_AMOY: "http://127.0.0.1:8001", E2E_RPC_SEPOLIA: "http://127.0.0.1:8002",
    E2E_LOCAL_AMOY_PIN: "1", E2E_LOCAL_SEPOLIA_PIN: "1", E2E_LOCAL_AMOY_HASH: zeroHash, E2E_LOCAL_SEPOLIA_HASH: zeroHash,
    E2E_LOCAL_OFFER_ID: "bid", E2E_LOCAL_OFFER_HASH: keccak256(signature) };
  const nodes = rpcNodes(env), { chain } = nodes.Amoy;
  const bid = { bidder: b, tradeId: "bid", price: String(money.value), tradeContractAddress: AMOY.marketplace };
  const info = { version: "anvil/test", offers: [bid], unavailable: false, released: 0 };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (info.unavailable && url.includes("/nfts?"))
      return new Response(new ReadableStream({ cancel() { info.released++; } }), { status: 503 });
    if (url.includes("/nfts?")) return Response.json({ data: [{ nft: { owner: a } }] });
    if (url.includes("/bids?")) return Response.json({ data: { results: info.offers } });
    const { method, params } = JSON.parse(String(init.body));
    const on = url.endsWith("sepolia") || url === env.E2E_RPC_SEPOLIA ? SEPOLIA : AMOY;
    return Response.json({ result: method === "web3_clientVersion" ? info.version : method === "eth_chainId" ? on.chain.id :
      method === "anvil_nodeInfo" ? { currentBlockNumber: 2 } : { hash: zeroHash, number: params[0] } });
  });
  t.mock.method(chain, "getBlock", async () => ({ number: 2n, timestamp: 2n }));
  t.mock.method(chain, "readContract", async ({ functionName }: { functionName: string }) =>
    new Map<string, unknown>([["ownerOf", a], ["isApprovedForAll", true], ["balanceOf", money.value], ["allowance", money.value], ["getNonce", 0n]]).get(functionName));
  const item = { contract: collection, itemId: "0" };
  const seed = acceptanceSeed(env, nodes, { origin, payTo, commit: "test" }, item, a, b, [a, b]);
  const wallet = testnetWallet({ key, chainId: SEPOLIA.chain.id, holds: true });
  const c = { a: { address: a, wallet, cut: [] }, b: { address: b }, chain, item, sites: origin, gas: true } as unknown as Context;
  wallet.allows = acceptsSeed(c, token);
  const sign = async (data = call()) => {
    await wallet.request({ method: "eth_requestAccounts" });
    return wallet.request({ method: "eth_signTypedData_v4", params: [a, JSON.stringify(purchaseData(a, data, 0n))] }) as Promise<Hex>;
  };
  return { env, info, c, seed, sign, wallet };
}

test("an unavailable local offer reports the status and releases the reply", async t => {
  const { info, seed } = fixture(t);
  info.unavailable = true;
  assert.match((await seed.pending())!, /503/);
  assert.equal(info.released, 1);
});

test("the local offer refuses deployed addresses and either remote chain node before signing", async t => {
  const { env, info, c, seed, wallet } = fixture(t);
  for (const name of ["E2E_REMOTE_ORIGIN", "E2E_RPC_AMOY", "E2E_RPC_SEPOLIA"])
    for (const host of ["shop.example", "localhost", "127.0.0.1.example"]) assert.throws(() => localEndpoints({ ...env, [name]: "https://" + host }));
  assert.equal(await seed.pending(), null);
  info.offers = [];
  assert.match((await seed.pending())!, /only open V3 offer/);
  info.version = "other";
  assert.match((await seed.pending())!, /Anvil/);
  await assert.rejects(seed.arm(c), /Anvil/);
  for (const address of [a, b]) {
    const deny = digest(address.toLowerCase());
    env.E2E_LOCAL_DENY_WALLETS = deny;
    env.E2E_LOCAL_DENY_WALLETS_SHA256 = digest(deny);
    assert.match((await seed.pending())!, /disposable/);
    await assert.rejects(seed.arm(c), /disposable/);
  }
  assert.equal(wallet.localPurchase, undefined);
});

test("the exact seeded offer permits one signature and one matching post", async t => {
  const { c, seed, sign, wallet } = fixture(t);
  const gate = await seed.arm(c);
  let count = 0;
  wallet.signedMeta = () => { count++; };
  const signed = await sign();
  const post = { transactionData: { from: a, params: [AMOY.marketplace, envelope(a, call(), signed, false)] } };
  gate.post(post);
  assert.throws(() => gate.post(post));
  await assert.rejects(sign());
  assert.equal(count, 1);
});

for (const fault of ["node", "signature", "amount", "beneficiary"]) test("a changed " + fault + " cannot release the acceptance", async t => {
  const { c, info, seed, sign, wallet } = fixture(t);
  await seed.arm(c);
  let count = 0;
  wallet.signedMeta = () => { count++; };
  if (fault === "node") info.version = "other";
  await assert.rejects(sign(call({ ...money, value: fault === "amount" ? 2n : money.value, beneficiary: fault === "beneficiary" ? b : a }, fault === "signature" ? zeroHash : signature)));
  assert.equal(count, 0);
});

test("only one mined local acceptance and one transfer to the new holder count", async () => {
  const tx = { from: payTo, to: AMOY.marketplace, input: "0x01", value: 0n };
  const transactions = [tx];
  let holder = b;
  const c = { a: { address: a }, b: { address: b }, chain: { chain: AMOY.chain, getTransaction: async () => tx,
    waitForTransactionReceipt: async () => ({ transactionHash: zeroHash, blockNumber: 3n, status: "success" }),
    getBlockNumber: async () => 3n, getBlock: async () => ({ transactions }), readContract: async () => holder,
    getContractEvents: async () => [{ transactionHash: zeroHash, args: { from: a, to: b } }] } } as unknown as Context;
  const relay = { posts: 1, hash: zeroHash, signed: [{ data: tx.input }] } as unknown as RelayState;
  const check = () => oneAcceptance(c, token, relay, 3n, payTo);
  await check();
  transactions.push(tx);
  await assert.rejects(check());
  transactions.pop();
  holder = a;
  await assert.rejects(check());
});
