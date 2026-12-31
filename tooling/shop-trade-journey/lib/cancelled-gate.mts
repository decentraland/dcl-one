import { readJson } from "./response.mts";
import { forwarding as trackForward, RELAY_MS } from "./actor.mts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decodeFunctionData, encodeFunctionData, erc20Abi, erc721Abi, parseAbi, maxUint256, verifyTypedData, isAddress, parseEther, toHex, zeroHash, type Hex } from "viem";
import type { Route } from "playwright-core";
import { TYPES } from "./staged.mts";
import { CALLS } from "./asked.mts";
import type { ChainClient } from "./funding.mts";
import { purchasePictures, Waiting } from "./evidence.mts";
import { AMOY } from "./places.mts";
import { checkPost, envelope } from "./polygon-relay.mts";
import type { Person } from "./scenarios.mts";
import { READS } from "./wallet.mts";

import { cancelledLocal, duplicatePurchase, listingCase, signsPurchase } from "./listing-states.mts";
export { cancelledLocal };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const loopback = /^https?:\/\/127\.0\.0\.1(:[0-9]+)?(\/[-a-zA-Z0-9_/.]*)?$/;
const block = (n: number) => Number.isSafeInteger(n) && n >= 0;
const digest = /^0x[0-9a-f]{64}$/i;
function requireLocal(ok: unknown): asserts ok {
  if (!ok) throw new Error("The isolated purchase was refused");
}

export function disposableWallets(env: NodeJS.ProcessEnv, addresses: readonly string[]) {
  const list = env.E2E_LOCAL_DENY_WALLETS;
  if (!list || hash(list) !== env.E2E_LOCAL_DENY_WALLETS_SHA256 || !addresses.length) return false;
  const denied = list.split("\n");
  return denied.every((v, i) => /^[\da-f]{64}$/.test(v) && (!i || v > denied[i - 1]!)) &&
    addresses.every(address => isAddress(address) && !denied.includes(hash(address.toLowerCase())));
}

export function localSettings(id: string, env: NodeJS.ProcessEnv, seller: Hex, buyer: Hex) {
  const { E2E_RPC_AMOY: rpc,
    E2E_LOCAL_CANCEL_PORT: port, E2E_LOCAL_CANCEL_TOKEN: token, E2E_REMOTE_ORIGIN: origin } = env;
  requireLocal(cancelledLocal(id) && env.E2E_ENV_FILE === undefined && env.E2E_LOCAL_SHOP === "1" &&
    origin && /^https:\/\/127\.0\.0\.1(:[0-9]+)?$/.test(origin) && new URL(origin).origin === origin &&
    rpc && loopback.test(rpc) && loopback.test(env.E2E_RPC_SEPOLIA ?? "") &&
    port && /^[1-9]\d{0,4}$/.test(port) && Number(port) < 65536 && token && /^[\w-]{32,}$/.test(token));
  requireLocal(!same(seller, buyer) && disposableWallets(env, [seller, buyer]));
  return { id, origin, rpc, seller, buyer, async helper(path: "seed" | "cancel" | "status" | "consume" | "mine", tradeId?: string): Promise<Seed> {
    try {
      const action = listingCase(id)!.end;
      const write = path !== "seed" && path !== "status";
      if (write) requireLocal(path === (action === "expired" ? "mine" : action === "used" ? "consume" : "cancel"));
      const res = await fetch("http://127.0.0.1:" + port + "/" + path, {
        method: write ? "POST" : "GET", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: write ? JSON.stringify({ caseId: id, tradeId }) : undefined,
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      });
      return await readJson(res, "The isolated purchase was refused") as Seed;
    } catch { throw new Error("The isolated seed could not be verified"); }
  } };
}

export type LocalRun = ReturnType<typeof localSettings>;
export type Seed = { expirySeconds?: number; uses?: number; cancelInput?: Hex; buyerC?: Hex;
  replacementId?: string; replacementPriceWei?: string; block?: number; timestamp?: number;
  caseId: string; seller: Hex; buyer: Hex; contract: Hex; relay: Hex; relayRpc: string;
  isolated: boolean; freshWallets: boolean; feeCapped: boolean; itemId: string; tokenId: string | null;
  priceWei: string; tradeId: string; pinBlock: number; pinHash: string; lastBlock: number; foldedBlock: number; receipt: Hex | null };

export function verifySeed(run: LocalRun, s: Seed, contract: Hex, payer: Hex | null, initial?: Seed) {
  requireLocal(s.isolated === true && s.freshWallets === true && s.feeCapped === true && s.caseId === run.id &&
    same(s.seller, run.seller) && same(s.buyer, run.buyer) && same(s.contract, contract) &&
    payer && same(s.relay, payer) && !same(payer, run.seller) && !same(payer, run.buyer) && s.relayRpc === run.rpc &&
    s.itemId === "0" && s.tokenId === (listingCase(run.id)?.resale ? "1" : null) && s.priceWei === String(parseEther("1")) &&
    /^[\w-]{1,128}$/.test(s.tradeId) && block(s.pinBlock) && digest.test(s.pinHash) && block(s.lastBlock) && block(s.foldedBlock));
  if (initial) requireLocal(s.tradeId === initial.tradeId && s.pinBlock === initial.pinBlock && same(s.pinHash, initial.pinHash) &&
    (listingCase(run.id)?.end === "expired" ? s.receipt === null : s.receipt && digest.test(s.receipt) && (!initial.receipt || same(s.receipt, initial.receipt))));
  else requireLocal(s.receipt === null);
}

type View = { version: string; chain: number; pin: string; height: number; hash: string };
export function verifyFork(s: Pick<Seed, "pinBlock" | "pinHash">, direct: View, site: View, chain: number = AMOY.chain.id) {
  for (const v of [direct, site]) requireLocal(/^anvil(?:\/|$)/i.test(v.version) && v.chain === chain &&
    same(v.pin, s.pinHash) && block(v.height) && v.height >= s.pinBlock && digest.test(v.hash));
  requireLocal(direct.height === site.height && same(direct.hash, site.hash));
}

async function view(url: string, pin: number): Promise<View> {
  const read = async <T,>(method: string, params: unknown[] = []) => {
    const res = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
    const answer = await readJson(res, "The isolated purchase was refused") as { result: T; error?: unknown };
    requireLocal(!answer.error && answer.result != null);
    return answer.result;
  };
  const at = (n: number) => read<{ hash: string; number: string }>("eth_getBlockByNumber", [toHex(n), false]);
  const [version, chain, info, base] = await Promise.all([read<string>("web3_clientVersion"), read<string>("eth_chainId"),
    read<{ currentBlockNumber: string | number }>("anvil_nodeInfo"), at(pin)]);
  const height = Number(info.currentBlockNumber);
  requireLocal(block(height) && Number(base.number) === pin);
  const head = await at(height);
  requireLocal(Number(head.number) === height);
  return { version, chain: Number(chain), pin: base.hash, height, hash: head.hash };
}

export async function proveFork(run: Pick<LocalRun, "rpc" | "origin">, seed: Pick<Seed, "pinBlock" | "pinHash">, place = AMOY) {
  const [direct, site] = await Promise.all([view(run.rpc, seed.pinBlock), view(run.origin + "/rpc/" + place.name.toLowerCase(), seed.pinBlock)]);
  verifyFork(seed, direct, site, place.chain.id);
  return BigInt(direct.height);
}

// Reconstruct the one permitted purchase from the mined cancellation, independent of the page's typed request.
export function cancellationCall(s: Seed, signature: Hex, input: Hex) {
  const decoded = decodeFunctionData({ abi: CALLS, data: input });
  requireLocal(decoded.functionName === "cancelSignature" && decoded.args[0].length === 1);
  const trade = decoded.args[0][0]!;
  const asset = trade.sent[0], payment = trade.received[0];
  const resale = listingCase(s.caseId)?.resale;
  requireLocal(cancelledLocal(s.caseId) && same(trade.signer, s.seller) && /^0x[\da-f]{130}$/i.test(signature) && same(trade.signature, signature) &&
    !trade.checks.externalChecks.length && !trade.checks.allowedProof.length && trade.checks.allowedRoot === zeroHash &&
    trade.sent.length === 1 && trade.received.length === 1 && asset && payment && asset.extra === "0x" && payment.extra === "0x" &&
    asset.assetType === (resale ? 3n : 4n) && same(asset.contractAddress, s.contract) && asset.value === (resale ? 1n : 0n) &&
    payment.assetType === 1n && same(payment.contractAddress, AMOY.mana) && payment.value === parseEther("1") &&
    same(payment.beneficiary, s.seller) && same(input, encodeFunctionData({ abi: CALLS, functionName: "cancelSignature", args: [[trade]] })));
  return encodeFunctionData({ abi: CALLS, functionName: "accept", args: [[{ ...trade, sent: [{ ...asset, beneficiary: s.buyer }] }]] });
}

export function purchaseData(from: Hex, functionData: Hex, nonce: bigint, approval = false) {
  const field = approval ? "functionSignature" : "functionData";
  return {
    types: {
      EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" },
        { name: "verifyingContract", type: "address" }, { name: "salt", type: "bytes32" }],
      MetaTransaction: [{ name: "nonce", type: "uint256" }, { name: "from", type: "address" }, { name: field, type: "bytes" }],
    },
    domain: { name: approval ? "Decentraland MANA(PoS)" : AMOY.signsAs, version: approval ? "1" : "1.0.0", verifyingContract: approval ? AMOY.mana : AMOY.marketplace, salt: toHex(AMOY.chain.id, { size: 32 }) },
    primaryType: "MetaTransaction", message: { nonce: String(nonce), from, [field]: functionData },
  };
}

export function singlePurchase(buyer: Hex, call: Hex, nonce: bigint, approval = false) {
  if (approval) requireLocal(call === exactApproval());
  const to = approval ? AMOY.mana : AMOY.marketplace;
  let phase: "ready" | "claimed" | "signed" | "closed" = "ready";
  let data: Hex | undefined;
  function take(expected: typeof phase) {
    const was = phase;
    phase = "closed";
    requireLocal(was === expected);
  }
  return {
    claim(input: unknown) {
      take("ready");
      const raw = input as ReturnType<typeof purchaseData>;
      const check = purchaseData(buyer, call, nonce, approval);
      requireLocal(same(raw.message.from, buyer) && same(raw.domain.verifyingContract, to));
      check.message.from = raw.message.from;
      check.domain.verifyingContract = raw.domain.verifyingContract;
      requireLocal(isDeepStrictEqual(raw, check));
      phase = "claimed";
    },
    signed(signature: Hex) {
      take("claimed");
      data = envelope(buyer, call, signature, approval);
      phase = "signed";
    },
    post(body: unknown) {
      take("signed");
      requireLocal(data);
      checkPost(body, buyer, { to, data, nonce, call });
    },
    matches(input: Hex) { return !!data && same(input, data); },
  };
}



// The direct node and the Shop must still see the same cancellation at the signing boundary.
export async function inspectCancellation(run: LocalRun, previous: Seed, chain: ChainClient, signature: Hex) {
  requireLocal(chain.transport.url === run.rpc && chain.chain.id === AMOY.chain.id);
  const s = await run.helper("status");
  verifySeed(run, s, previous.contract, previous.relay, previous);
  const hash = s.receipt!;
  const [head, receipt, tx, nonce, allowance] = await Promise.all([
    proveFork(run, s), chain.getTransactionReceipt({ hash }), chain.getTransaction({ hash }),
    chain.readContract({ address: AMOY.marketplace, abi: parseAbi(["function getNonce(address) view returns (uint256)"]), functionName: "getNonce", args: [run.buyer] }),
    chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance", args: [run.buyer, AMOY.marketplace] }),
  ]);
  requireLocal(receipt.status === "success" && receipt.blockHash === tx.blockHash && head >= receipt.blockNumber &&
    same(tx.hash, hash) && same(receipt.transactionHash, hash) && same(tx.from, run.seller) && tx.to &&
    same(tx.to, AMOY.marketplace) && tx.value === 0n && allowance === (run.id === "UC-12w" ? maxUint256 : parseEther("1")));
  requireBehind(s, receipt.blockNumber, head);
  return { s, head, block: receipt.blockNumber, call: cancellationCall(s, signature, tx.input), nonce };
}

export function requireBehind(s: Seed, block: bigint, head: bigint) {
  if (BigInt(s.lastBlock) >= block || BigInt(s.foldedBlock) >= block)
    throw new Waiting("Repeat with the index behind. Trade index " + s.lastBlock + ", folded " + s.foldedBlock +
      ", cancellation " + block + ", chain " + head + ".");
}

export async function preparePurchase(run: LocalRun, chain: ChainClient, contract: Hex, relay: Hex | null) {
  requireLocal(chain.transport.url === run.rpc && chain.chain.id === AMOY.chain.id);
  const seed = await run.helper("seed");
  verifySeed(run, seed, contract, relay);
  await proveFork(run, seed);
  return { run, seed };
}

export async function armPurchase(local: Purchase, chain: ChainClient, cancelled: Seed, signature: Hex) {
  const { run, seed, lock } = local;
  requireLocal(signsPurchase(run.id));
  verifySeed(run, cancelled, seed.contract, seed.relay, seed);
  const press = await inspectCancellation(run, cancelled, chain, signature);
  lock.arm(press.call, press.nonce, async () => {
    const fresh = await inspectCancellation(run, cancelled, chain, signature);
    requireLocal(fresh.nonce === press.nonce && fresh.call === press.call && fresh.block === press.block);
  });
  return press;
}

export type Purchase = Awaited<ReturnType<typeof preparePurchase>> & { lock: Awaited<ReturnType<typeof protectPurchase>> };

export function relayTarget(origin: string, url: string, method: string, main: boolean) {
  return main && method === "POST" && url === origin + "/transactions-api/v1/transactions";
}

function readOnly(body: unknown) {
  const calls = Array.isArray(body) ? body : [body];
  return calls.length > 0 && calls.every(c => c && [...READS, "eth_chainId", "net_version"].includes(c.method));
}

export function safeText(text: string) {
  return text.replace(/(?:0x)?[\da-f]{64,}/gi, "[redacted]");
}

export const exactApproval = () => encodeFunctionData({ abi: erc20Abi, functionName: "approve",
  args: [AMOY.marketplace, maxUint256] });

export async function settleMoment<T>(id: string, approve: () => Promise<T>, cancel: () => Promise<void>) {
  requireLocal(id === "UC-12w" || id === "UC-12x");
  const reply = id === "UC-12w" ? await approve() : { ok: false, not_sent: true };
  await cancel();
  return reply;
}

// Before cancellation there is no receipt to identify the order. Recheck A's actual signature and ownership.
async function liveOrder(run: LocalRun, chain: ChainClient, seed: Seed, signature: Hex) {
  requireLocal(chain.transport.url === run.rpc && chain.chain.id === AMOY.chain.id && seed.cancelInput &&
    seed.tokenId === "1" && seed.receipt === null && seed.uses === 1);
  const fresh = await run.helper("status");
  verifySeed(run, fresh, seed.contract, seed.relay);
  requireLocal(fresh.cancelInput === seed.cancelInput && fresh.tradeId === seed.tradeId && fresh.pinHash === seed.pinHash &&
    fresh.pinBlock === seed.pinBlock);
  const call = cancellationCall(seed, signature, seed.cancelInput);
  const order = decodeFunctionData({ abi: CALLS, data: seed.cancelInput });
  requireLocal(order.functionName === "cancelSignature");
  const trade = order.args[0][0]!;
  const head = await proveFork(run, seed);
  const approve = run.id === "UC-12w";
  const [block, owner, allowance, nonce, valid] = await Promise.all([
    chain.getBlock({ blockNumber: head }),
    chain.readContract({ address: seed.contract, abi: erc721Abi, functionName: "ownerOf", args: [1n] }),
    chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance", args: [run.buyer, AMOY.marketplace] }),
    chain.readContract({ address: approve ? AMOY.mana : AMOY.marketplace, abi: parseAbi(["function getNonce(address) view returns (uint256)"]),
      functionName: "getNonce", args: [run.buyer] }),
    verifyTypedData({ address: run.seller, signature, primaryType: "Trade", types: TYPES, message: trade,
      domain: { name: AMOY.signsAs, version: "1.0.0", verifyingContract: AMOY.marketplace, salt: toHex(AMOY.chain.id, { size: 32 }) } }),
  ]);
  requireLocal(valid && same(owner, run.seller) && trade.checks.uses === 1n && trade.checks.expiration > block.timestamp &&
    trade.checks.effective <= block.timestamp && allowance === (approve ? 0n : parseEther("1")));
  return { call: approve ? exactApproval() : call, head, nonce };
}

export async function armMoment(local: Purchase, chain: ChainClient, signature: Hex, afterCancel: () => Promise<void>) {
  const { run, seed, lock } = local;
  requireLocal(run.id === "UC-12w" || run.id === "UC-12x");
  const initial = await liveOrder(run, chain, seed, signature);
  const observed: { cancelled?: Hex; approval?: Hex; blocks?: string } = {};
  lock.arm(initial.call, initial.nonce, async () => {
    const now = await liveOrder(run, chain, seed, signature);
    requireLocal(now.call === initial.call && now.nonce === initial.nonce);
  }, {
    async approved(hash) {
      requireLocal(run.id === "UC-12w" && digest.test(hash));
      const [tx, receipt, available] = await Promise.all([chain.getTransaction({ hash }),
        chain.waitForTransactionReceipt({ hash, timeout: 20_000 }),
        chain.readContract({ address: AMOY.mana, abi: erc20Abi, functionName: "allowance", args: [run.buyer, AMOY.marketplace] })]);
      requireLocal(receipt.status === "success" && receipt.blockNumber > initial.head && same(tx.from, seed.relay) &&
        tx.to && same(tx.to, AMOY.mana) && !tx.value && lock.matches(tx.input) && available === maxUint256);
      observed.approval = hash;
    },
    async cancel() {
      requireLocal(!observed.cancelled && (run.id === "UC-12x" || observed.approval));
      const result = await run.helper("cancel", seed.tradeId);
      verifySeed(run, result, seed.contract, seed.relay, seed);
      const tx = await chain.getTransaction({ hash: result.receipt! });
      requireLocal(tx.input.toLowerCase() === seed.cancelInput!.toLowerCase());
      const proof = await inspectCancellation(run, result, chain, signature);
      observed.cancelled = result.receipt!;
      observed.blocks = "After cancellation: index " + proof.s.lastBlock + ", folded " + proof.s.foldedBlock +
        ", receipt " + proof.block + ", chain " + proof.head + ".";
      await afterCancel();
    },
  });
  return { observed, head: initial.head };
}

type Moment = { approved(hash: Hex): Promise<void>; cancel(): Promise<void> };

export async function protectPurchase(b: Person, run: LocalRun) {
  const { wallet, cut, context, page } = b;
  const { origin, buyer } = run;
  const state = { signed: false, posted: false, answer: "not requested", duplicates: 0 };
  let purchase: ReturnType<typeof singlePurchase> | undefined;
  let privateSignature: string | undefined;
  let moment: Moment | undefined;
  let closed = false;
  let attempts = 0;
  const alone = () => requireLocal(!closed && !cut.length && !page.isClosed() && wallet.holds &&
    wallet.chainId() === AMOY.chain.id && same(wallet.address, buyer) && same(b.address, buyer) &&
    context.pages().length === 1 && context.pages()[0] === page && new URL(page.url()).origin === origin);
  requireLocal(wallet.holds && !wallet.standIn && !wallet.localPurchase && same(wallet.address, buyer));
  purchasePictures(page, origin);
  context.on("page", () => { cut.push("Another tab opened in the isolated run"); });
  await context.routeWebSocket("**/*", socket => { void socket.close(); });
  await context.route("**/*", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const write = !["GET", "HEAD", "OPTIONS"].includes(method);
    const relay = /\/transactions(?:-api|\/|$)/i.test(url.pathname) || !!req.postData()?.includes('"transactionData"');
    let forwarding = false;
    try {
      if (relay) {
        if (attempts++ && (state.posted || run.id === "UC-12x" && state.signed) && relayTarget(origin, req.url(), method, req.frame() === page.mainFrame())) {
          state.duplicates++;
          cut.push(duplicatePurchase);
          return await route.abort().catch(() => {});
        }
        alone();
        requireLocal(attempts === 1 && purchase && relayTarget(origin, req.url(), method, req.frame() === page.mainFrame()));
        requireLocal(/^application\/json(?:;|$)/i.test(req.headers()["content-type"] ?? ""));
        const body: unknown = JSON.parse(req.postData()!);
        purchase.post(body);
        if (run.id === "UC-12x") {
          requireLocal(moment);
          const json = await settleMoment(run.id, async () => { throw new Error(); }, moment.cancel);
          state.answer = "simulated refusal after cancellation, not_sent=true";
          return await route.fulfill({ status: 400, json });
        }
        requireLocal(signsPurchase(run.id) || run.id === "UC-12w" && moment);
        state.posted = true;
        state.answer = "no reply confirmed";
        const received = trackForward(b);
        const response = await route.fetch({ postData: JSON.stringify(body), maxRedirects: 0, maxRetries: 0, timeout: RELAY_MS })
          .catch((error: unknown) => { received(0, undefined); throw error; });
        const status = response.status();
        if (status >= 300 && status < 400) received(0, undefined);
        requireLocal(status < 300 || status >= 400);
        const result = await response.json().catch(() => null);
        received(status, result);
        if (run.id === "UC-12w") {
          requireLocal(moment && response.ok() && result?.ok === true && !result.deduplicated);
          await settleMoment(run.id, () => moment!.approved(result.txHash), moment.cancel);
        }
        const code = typeof result?.code === "string" && /^[a-z_]{1,48}$/.test(result.code) ? " " + result.code : "";
        state.answer = "HTTP " + status + code + (typeof result?.not_sent === "boolean" ? ", not_sent=" + result.not_sent : "") +
          (digest.test(result?.txHash) ? ", hash returned" : "");
        return await route.fulfill({ response });
      }
      if (privateSignature) requireLocal(![url.href, req.postData(), JSON.stringify(req.headers())]
        .some(value => value?.toLowerCase().includes(privateSignature!)));
      if (url.origin !== origin || url.username || url.password) {
        requireLocal(!write);
        return await route.abort().catch(() => {});
      }
      if (write && url.pathname.startsWith("/rpc/")) requireLocal(method === "POST" && readOnly(req.postDataJSON()));
      if (!purchase) return await route.fallback();
      if (write) requireLocal(method === "POST" && (url.pathname === "/rpc/amoy" ||
        (["/shop-api/v1/profiles/faces", "/credits/prices/quote"].includes(url.pathname) && !/[a-f0-9]{64}/i.test(req.postData() ?? ""))));
      forwarding = true;
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 12_000 });
      forwarding = false;
      requireLocal(response.status() < 300 || response.status() >= 400 || response.status() === 304);
      await route.fulfill({ response });
    } catch (e) {
      if (e instanceof Waiting) cut.push(e.message);
      else if (!forwarding && (!page.isClosed() || relay || write)) cut.push(relay ? "Local relay request refused or interrupted" : "Unexpected route in the isolated run: " + safeText(url.pathname));
      await route.abort().catch(() => {});
    }
  });
  return {
    state,
    arm(call: Hex, nonce: bigint, recheck: () => Promise<void>, during?: Moment) {
      alone();
      const approval = run.id === "UC-12w";
      requireLocal(!purchase && (during ? approval || run.id === "UC-12x" : signsPurchase(run.id)));
      moment = during;
      const gate = purchase = singlePurchase(buyer, call, nonce, approval);
      wallet.refuses = asked => asked.call?.name !== (approval ? "approve" : "accept");
      wallet.beforeSwitch = () => { cut.push("Unexpected network switch"); throw new Error("Amoy only"); };
      wallet.localPurchase = {
        async beforeSign(raw) {
          try {
            gate.claim(raw);
            alone();
            await recheck();
            alone();
          } catch (e) {
            cut.push(e instanceof Waiting ? e.message : "The exact local purchase could not be confirmed");
            throw new Error("Signature refused");
          }
        },
        containsSignature(params) {
          return !!privateSignature && JSON.stringify(params).toLowerCase().includes(privateSignature);
        },
        signed(signature) {
          if (run.id === "UC-12x") privateSignature = signature.slice(2, 130).toLowerCase();
          state.signed = true;
          alone();
          gate.signed(signature);
        },
      };
    },
    close() { closed = true; },
    matches(input: Hex) { return purchase?.matches(input) ?? false; },
  };
}
