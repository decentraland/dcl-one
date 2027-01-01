import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { createServer, request as internal } from "node:http";
import { request } from "node:https";
import { writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Hex, type PrivateKeyAccount, type TransactionReceipt, type TransactionSerialized,
  encodeFunctionData, keccak256, maxUint256, parseAbi, parseTransaction, recoverTransactionAddress,
  parseSignature, serializeTransaction, verifyTypedData, zeroHash, parseEventLogs, erc721Abi, zeroAddress, toHex,
} from "viem";
import { contracts, envelope, exactCall, one, relayData, type Terms } from "./amoy-intent.mts";
import { admission } from "./stack-intent.mts";
import { planFor, storeStep } from "./stack-plan.mts";
import type { Lifetime } from "./stack-life.mts";
import type { Rpc } from "./stack-store.mts";

export const relayPath = "/transactions-api/v1/transactions";
const feeCap = 1_250_000_000n;
const view = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function getNonce(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
]);

function check(value: unknown): asserts value {
  if (!value) throw Error("Local relay proof refused");
}

type Lane = {
  tradeTicket?: string; buying?: boolean; publication: string; root: string; buyer: PrivateKeyAccount; relay: Hex; collection: Hex;
  read: Rpc; verify(): Promise<void>; send(raw: Hex): Promise<unknown>;
};

export function terms(buyer: Hex, collection: Hex): Terms {
  return { id: "UC-01a", account: buyer, collection, items: ["0"], other: zeroAddress,
    token: "", orderHash: zeroHash, nonces: { mana: 0, store: 0, market: 0, collection: 0, credits: 0 },
    marketIndex: 0, signerIndex: 0, otherIndex: 0 };
}

async function expected(t: Terms, step: number) {
  const { action } = storeStep(step);
  const asset = action === "buy" ? "store" : "mana";
  const data = await exactCall(t, action, "0x");
  const target = contracts(t)[asset];
  const typed = envelope(t, asset, data, false);
  check(isDeepStrictEqual(typed.domain, {
    name: step ? "Decentraland Collection Store" : "Decentraland MANA(PoS)",
    version: "1", salt: toHex(80002, { size: 32 }), verifyingContract: target,
  }));
  check(typed.message.from === t.account && typed.message.nonce === "0" &&
    typed.message.functionSignature === data && Object.keys(typed.message).length === 3);
  return { target, data, typed };
}

export async function browserIntent(t: Terms, step: number, params: unknown[]) {
  check(Array.isArray(params) && params.length === 2 && typeof params[0] === "string" &&
    params[0].toLowerCase() === t.account.toLowerCase() && typeof params[1] === "string");
  const { target, data } = await expected(t, step);
  const typed = JSON.parse(params[1]);
  const from = typed.message.from, to = typed.domain.verifyingContract;
  check(from.toLowerCase() === t.account.toLowerCase() && to.toLowerCase() === target.toLowerCase());
  const wanted = envelope(t, step ? "store" : "mana", data, true);
  wanted.message.from = from;
  wanted.domain.verifyingContract = to;
  check(isDeepStrictEqual(typed, wanted));
  return { from, to };
}

async function snapshot(lane: Lane, step: number) {
  const { read, relay, buyer: { address: b } } = lane;
  const { mana, store } = contracts(terms(b, lane.collection));
  const uint = async (method: string, ...args: unknown[]) => {
    const value = await read(method, args);
    check(typeof value === "string" && /^0x[0-9a-f]+$/i.test(value));
    return BigInt(value);
  };
  const call = (to: Hex, data: Hex) => uint("eth_call", { to, data }, "latest");
  const nonce = encodeFunctionData({ abi: view, functionName: "getNonce", args: [b] });
  check(await uint("eth_getBalance", b, "latest") === 0n);
  for (const tag of ["latest", "pending"]) {
    check(await uint("eth_getTransactionCount", b, tag) === 0n);
    check(await uint("eth_getTransactionCount", relay, tag) === BigInt(step));
  }
  check(await call(mana, nonce) === BigInt(step > 0) && await call(store, nonce) === BigInt(step > 1));
  check(await call(mana, encodeFunctionData({ abi: view, functionName: "balanceOf", args: [b] })) === (step < 2 ? one : 0n));
  if (step < 2) check(await call(mana, encodeFunctionData({ abi: view, functionName: "allowance", args: [b, store] })) === (step ? maxUint256 : 0n));
  return { height: await uint("eth_blockNumber"), balance: await uint("eth_getBalance", relay, "latest") };
}

export async function inspect(raw: Hex, relay: Hex, t: Terms, step: number, sig: Hex) {
  const proof = { signature: { ...parseSignature(sig) } };
  const tx = parseTransaction(raw as TransactionSerialized);
  check(tx.type === "eip1559" || tx.type === "legacy");
  const price = tx.type === "legacy" ? tx.gasPrice : tx.maxFeePerGas;
  check(tx.type === "legacy" || (!("accessList" in tx && tx.accessList?.length) && tx.maxPriorityFeePerGas! <= price!));
  check(tx.chainId === 80002 && tx.nonce === step && !tx.value && tx.gas && tx.gas <= storeStep(step).cap &&
    price && price <= feeCap && tx.r && tx.s && serializeTransaction(tx) === raw);
  check(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized }) === relay);
  const { target, typed, data } = await expected(t, step);
  check(tx.to?.toLowerCase() === target.toLowerCase() && tx.data === relayData(t.account, data, sig, storeStep(step).packed));
  check(await verifyTypedData({ ...typed, primaryType: "MetaTransaction", address: t.account, ...proof }));
  return { hash: keccak256(raw), price, limit: tx.gas, to: target.toLowerCase(), data: tx.data };
}

type Decoded = Awaited<ReturnType<typeof inspect>>;
async function reconcile(lane: Lane, step: number, tx: Decoded, before: Awaited<ReturnType<typeof snapshot>>) {
  const { read, buyer, collection, relay } = lane;
  // Anvil can return the hash before its autominer publishes the block.
  for (let i = 0; i < 100 && BigInt(String(await read("eth_blockNumber", []))) === before.height; i++)
    await sleep(50);
  const block = await read("eth_getBlockByNumber", ["latest", false]) as { hash: Hex; transactions: Hex[] };
  check(block.transactions.length === 1 && block.transactions[0] === tx.hash);
  const r = await read("eth_getTransactionReceipt", [tx.hash]) as Omit<TransactionReceipt, "status"> & { status: Hex };
  check(r);
  const after = await snapshot(lane, step + 1);
  const mined = await read("eth_getTransactionByHash", [tx.hash]) as {
    hash: Hex; from: Hex; to: Hex; input: Hex; nonce: Hex; blockHash: Hex; blockNumber: Hex;
  };
  check(r.status === "0x1" && r.transactionHash === tx.hash && mined.hash === tx.hash &&
    r.blockHash === mined.blockHash && r.blockHash === block.hash &&
    BigInt(r.blockNumber) === BigInt(mined.blockNumber) &&
    BigInt(r.blockNumber) === before.height + 1n && after.height === before.height + 1n &&
    BigInt(mined.nonce) === BigInt(step) && mined.from === relay.toLowerCase() && r.from === mined.from &&
    r.to === mined.to && mined.to === tx.to && mined.input === tx.data);
  const used = BigInt(r.gasUsed), price = BigInt(r.effectiveGasPrice);
  check(used > 0n && used <= tx.limit && price > 0n && price <= tx.price && before.balance - after.balance === used * price);
  const moved = parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: r.logs.filter(l => l.address.toLowerCase() === collection.toLowerCase()) });
  check(moved.length === step);
  if (step) {
    const { from, to, tokenId } = moved[0].args;
    check(from === zeroAddress && to === buyer.address && tokenId >> 216n === 0n);
    const data = encodeFunctionData({ abi: view, functionName: "ownerOf", args: [tokenId] });
    check(BigInt(String(await read("eth_call", [{ to: collection, data }, "latest"]))) === BigInt(buyer.address));
  }
  return { used: String(used), limit: String(tx.limit), price: String(price), maximum: String(tx.price) };
}

export function relayOrigin(origin: string, port: number) {
  check(Number.isInteger(port) && port > 1024 && port <= 65535 && origin === "https://127.0.0.1:" + port);
  return origin;
}

// Direct TLS to the newly built gateway, no proxy, redirects, retries or browser.
async function exchange(port: number, ca: Buffer, body?: unknown) {
  const origin = relayOrigin("https://127.0.0.1:" + port, port);
  let timer: NodeJS.Timeout;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const fail = () => reject(Error("Local Shop did not confirm the request"));
    const req = request(origin + (body ? relayPath : "/contracts/addresses.json"), {
      ca, agent: false, rejectUnauthorized: true, method: body ? "POST" : "GET",
      headers: { "content-type": "application/json" },
    }, res => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 256_000) {
          reject(Error("Local Shop response too large"));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      }).on("error", fail).on("end", () => {
        if (res.statusCode !== 200 || !res.complete) return fail();
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { fail(); }
      });
    });
    // One deadline, including an incomplete or continuously streaming response.
    timer = setTimeout(() => {
      reject(Error("Local Shop request timed out"));
      req.destroy();
    }, 40_000);
    req.on("error", fail).end(body ? JSON.stringify(body) : undefined);
  }).finally(() => clearTimeout(timer));
}

// Only the guard knows this one-use ticket. Never route publication through the browser gateway.
export async function publishHead(port: number, ticket: string, height: bigint) {
  check(Number.isInteger(port) && port > 1024 && port <= 65535 && /^[a-f0-9]{64}$/.test(ticket));
  const head = Number(height);
  check(Number.isSafeInteger(head) && head > 0);
  const body = JSON.stringify({ head });
  await new Promise<void>((resolve, reject) => {
    const fail = () => reject(Error("Local publication failed"));
    const req = internal({ host: "127.0.0.1", port, path: "/local/publish", method: "POST", agent: false,
      signal: AbortSignal.timeout(40_000), headers: { "content-type": "application/json", "x-local-proof": ticket },
    }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => {
        text += chunk;
        if (text.length > 64) { fail(); res.destroy(); }
      }).on("error", fail).on("end", () => {
        if (res.statusCode === 200 && !res.headers.location && res.complete && text === body) resolve();
        else fail();
      });
    });
    req.on("error", fail).end(body);
  });
}

export async function writeGate(life: Lifetime, lane: Lane) {
  const order = lane.tradeTicket ? admission(lane.tradeTicket) : undefined;
  const plan = planFor(lane.buying ? "UC-01a" : "--prove-relay");
  const t = terms(lane.buyer.address, lane.collection);
  const ticket = randomBytes(32).toString("hex");
  let step = 0, phase = "ready", minedHead = 0n;
  let sig: Hex, posted: unknown, confirmed: Hex | undefined;
  const costs: Awaited<ReturnType<typeof reconcile>>[] = [];
  const close = () => { if (server.listening) server.close(); };
  const refuse = () => { phase = "refused"; close(); };
  const live = (state: string) => check(!life.closing && phase === state);
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    res.setHeader("connection", "close");
    try {
      live("posted");
      phase = "checking";
      check(req.method === "POST" && req.url === "/" + ticket && req.headers.origin === undefined &&
        req.headers.host === "127.0.0.1:" + req.socket.localPort && req.socket.remoteAddress === "127.0.0.1");
      let text = "";
      for await (const chunk of req.setEncoding("utf8")) {
        text += chunk;
        check(text.length <= 8192);
      }
      const call = JSON.parse(text);
      check(Object.keys(call).sort().join() === "id,jsonrpc,method,params" && call.jsonrpc === "2.0" &&
        Number.isSafeInteger(call.id) && call.method === "eth_sendRawTransaction" &&
        Array.isArray(call.params) && call.params.length === 1 && typeof call.params[0] === "string");
      const raw = call.params[0] as TransactionSerialized;
      const tx = await inspect(raw, lane.relay, t, step, sig);
      const before = await snapshot(lane, step);
      check(before.balance >= tx.price * tx.limit);
      await lane.verify();
      live("checking");
      phase = "reserved";
      if (step + 1 === plan.length) close();
      const journal = lane.root + "/relay-" + step;
      writeFileSync(journal, tx.hash + "\n", { mode: 0o600, flag: "wx", flush: true });
      check(await lane.send(raw) === tx.hash);
      const cost = await reconcile(lane, step, tx, before);
      live("reserved");
      minedHead = before.height + 1n;
      costs.push(cost);
      confirmed = tx.hash;
      phase = "mined";
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: tx.hash }));
    } catch {
      refuse();
      res.writeHead(403).end();
    }
  });
  server.on("clientError", (_, socket) => { refuse(); socket.destroy(); });
  life.own(() => { refuse(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  check(bound && typeof bound !== "string");
  const relay: { hash: Hex }[] = [];
  async function sign(port: number, params?: unknown[]) {
    live("ready");
    phase = "checking request";
    const ca = readFileSync(lane.root + "/cert");
    const doc = await exchange(port, ca);
    const book = doc.amoy as Record<string, string>;
    const targets = contracts(t);
    check(book?.MANAToken?.toLowerCase() === targets.mana.toLowerCase() &&
      book?.CollectionStore?.toLowerCase() === targets.store.toLowerCase());
    const { target, typed, data } = await expected(t, step);
    const { from, to } = params ? await browserIntent(t, step, params) : { from: t.account, to: target };
    const before = await snapshot(lane, step);
    check(before.balance >= plan[step].cap * feeCap);
    await lane.verify();
    live("checking request");
    sig = await lane.buyer.signTypedData({ ...typed, primaryType: "MetaTransaction" });
    live("checking request");
    posted = { transactionData: { from, params: [to, relayData(t.account, data, sig, plan[step].packed)] } };
    phase = "signed";
    return sig;
  }
  async function accept(reply: unknown, api?: number) {
    live("mined");
    check(confirmed && isDeepStrictEqual(reply, { ok: true, txHash: confirmed }));
    if (lane.buying && step + 1 === plan.length) {
      phase = "publishing";
      check(api && lane.publication !== ticket);
      await lane.verify();
      live("publishing");
      await publishHead(api, lane.publication, minedHead);
      live("publishing");
    }
    relay.push({ hash: confirmed });
    phase = ++step === plan.length ? "done" : "ready";
  }
  return {
    port: bound.port, ticket, refuse, relay,
    async ask(port: number, params: unknown[]) {
      try {
        check(lane.buying && Array.isArray(params));
        return await sign(port, params);
      } catch (error) { refuse(); throw error; }
    },
    async reply(body: unknown, api: number) {
      try { check(lane.buying); await accept(body, api); }
      catch (error) { refuse(); throw error; }
    },
    complete() { live("done"); check(costs.length === plan.length && relay.length === plan.length); return costs; },
    admitTrade(body: unknown, headers: Record<string, unknown>) {
      try {
        live("storing");
        check(order);
        return order.take(body, headers);
      } catch (error) { refuse(); throw error; }
    },
    admit(body: unknown) {
      try {
        live("signed");
        check(isDeepStrictEqual(body, posted));
        phase = "posted";
        return ticket;
      } catch (error) { refuse(); throw error; }
    },
    async run(port: number) {
      try {
        check(!lane.buying);
        live("ready");
        const ca = readFileSync(lane.root + "/cert");
        for (let i = 0; i < plan.length; i++) {
          await sign(port);
          await accept(await exchange(port, ca, posted));
        }
        await lane.verify();
        return this.complete();
      } catch (error) { refuse(); throw error; }
    },
  };
}
