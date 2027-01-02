import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { createServer, request as internal } from "node:http";
import { request } from "node:https";
import { writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  hashTypedData, type Hex, type PrivateKeyAccount, type TransactionReceipt, type TransactionSerialized,
  encodeFunctionData, keccak256, maxUint256, parseAbi, parseTransaction, recoverTransactionAddress,
  parseSignature, serializeTransaction, verifyTypedData, zeroHash, parseEventLogs, erc721Abi, zeroAddress, toHex,
} from "viem";
import { contracts, envelope, exactCall, one, relayData, same, type Terms } from "./amoy-intent.mts";
import { acceptance, bought, cancellation, direct, effect, handed, movements, permission, revocation, tradeState, type BoundOrder, type Call, type Kept } from "./stack-accept.mts";
import { creatorState, opened, opening, saleSeconds, sellDraft } from "./stack-creator.mts";
import { creditCall, creditMoves, creditState, type oneCredit } from "./stack-credits.mts";
import type { Issued } from "./credits.mts";
import { royalties } from "./stack-store.mts";
import { admission, readStored, tradePath, validIdentity, walletDraft, type TradePost, type TradeStatus } from "./stack-intent.mts";
import { isTrade, itemsOf, planFor, salePrice, sellsItem, signsTrade, storeStep, tradeCases, type End, type TradeId } from "./stack-plan.mts";
import { failedAt, type Lifetime } from "./stack-life.mts";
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

export type TradeInput = { params: unknown[] } | { headers: Record<string, string>; body: unknown };
type AfterPublication = (state: End) => Promise<void>;

function message(input: TradeInput, signer: Hex) {
  check("params" in input && Array.isArray(input.params) && input.params.length === 2);
  const [actor, payload] = input.params;
  check(typeof actor === "string" && signer.toLowerCase() === actor.toLowerCase() && typeof payload === "string");
  return JSON.parse(payload);
}

// The order in which the cart's page sends its two items: the one they were added in. Both cost the same, and the catalogue lists equal prices by item ID.
const cartOrder = ["0", "1"];

type Lane = {
  browserTrade?: boolean;
  trade?: {
    id: TradeId; actors: Record<"a" | "b", PrivateKeyAccount>; creator: Hex; deadline: number;
    // One ticket for each trade that the case stores, and one for each publication before the last.
    tickets: string[]; passes: string[];
    bind(signer: Hex, digest: Hex, salt: Hex, listingHash?: Hex, price?: bigint): BoundOrder;
    headers(actor: "a" | "b"): Promise<Record<string, string>>;
    tick(id: string, effective: number, active: () => boolean): Promise<bigint>;
    // Only a payment with Credits has one.
    credit?: ReturnType<typeof oneCredit>;
  };
  buying?: boolean; publication: string; root: string; buyer: PrivateKeyAccount; relay: Hex; collection: Hex;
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
  return inspectRelay(raw, relay, step, sig, { ...await expected(t, step), ...storeStep(step), account: t.account });
}

type Expected = Awaited<ReturnType<typeof expected>> & { account: Hex; packed: boolean; cap: bigint };
export async function inspectRelay(raw: Hex, relay: Hex, step: number, sig: Hex, want: Expected) {
  const proof = { signature: { ...parseSignature(sig) } };
  const tx = parseTransaction(raw as TransactionSerialized);
  check(tx.type === "eip1559" || tx.type === "legacy");
  const price = tx.type === "legacy" ? tx.gasPrice : tx.maxFeePerGas;
  check(tx.type === "legacy" || (!("accessList" in tx && tx.accessList?.length) && tx.maxPriorityFeePerGas! <= price!));
  check(tx.chainId === 80002 && tx.nonce === step && !tx.value && tx.gas && tx.gas <= want.cap &&
    price && price <= feeCap && tx.r && tx.s && serializeTransaction(tx) === raw);
  check(await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized }) === relay);
  const { target, typed, data, account } = want;
  check(tx.to?.toLowerCase() === target.toLowerCase() && tx.data === relayData(account, data, sig, want.packed));
  check(await verifyTypedData({ ...typed, primaryType: "MetaTransaction", address: account, ...proof }));
  return { hash: keccak256(raw), price, limit: tx.gas, to: target.toLowerCase(), data: tx.data };
}

type State = Awaited<ReturnType<typeof tradeState>>;
type Rates = State["rates"] & { funds?: bigint };
// What the lane expects of the chain between two steps. `sent`: how many relayed calls ran.
type Market = { order: Terms; rates: Rates; sent: number; kept: Kept[] };
// The relayed call being sent, and what the trades become once it is mined.
type Deal = { action: string; call: Call; becomes?: "sold" | "cancelled"; credit?: Issued };

async function stateOf(lane: Lane, order: Terms, sent: number, kept: Kept[] = []) {
  check(lane.trade);
  const { creator, credit } = lane.trade;
  if (sellsItem(lane.trade.id)) return creatorState(lane.read, order, lane.relay, creator, sent, kept);
  if (!credit) return tradeState(lane.read, order, lane.relay, creator, sent, kept);
  check((sent === 0 || sent === 1) && !kept.length);
  return creditState(lane.read, order, lane.relay, creator, sent);
}

async function marketState(lane: Lane, { order, rates, sent, kept }: Market) {
  const state = await stateOf(lane, order, sent, kept);
  check(state.marketIndex === order.marketIndex && isDeepStrictEqual(state.rates, rates));
  return state;
}

type Decoded = Awaited<ReturnType<typeof inspect>>;
async function reconcile(lane: Lane, step: number, tx: Decoded, before: Awaited<ReturnType<typeof snapshot>>, deal?: Deal, market?: Market) {
  const { read, buyer, collection, relay } = lane;
  // Anvil can return the hash before its autominer publishes the block.
  for (let i = 0; i < 100 && BigInt(String(await read("eth_blockNumber", []))) === before.height; i++)
    await sleep(50);
  const block = await read("eth_getBlockByNumber", ["latest", false]) as { hash: Hex; transactions: Hex[] };
  check(block.transactions.length === 1 && block.transactions[0] === tx.hash);
  const r = await read("eth_getTransactionReceipt", [tx.hash]) as Omit<TransactionReceipt, "status"> & { status: Hex };
  check(r);
  if (deal) {
    check(market && market.sent === step);
    market.sent++;
    if (deal.becomes) {
      check(market.kept.length === 1);
      market.kept[0].status = deal.becomes;
    }
  }
  const after = market ? await marketState(lane, market) : await snapshot(lane, step + 1);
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
  const cost = { used: String(used), limit: String(tx.limit), price: String(price), maximum: String(tx.price) };
  if (deal && market) {
    if (deal.becomes === "sold") {
      check("digest" in deal.call);
      movements(r.logs, market.order, market.rates, deal.call);
    } else if (deal.credit) creditMoves(r.logs, market.order, market.rates, deal.credit);
    else if (deal.action === "transfer") handed(r.logs, market.order);
    else if (deal.action === "open-sales") opened(r.logs, market.order, deal.call);
    else if (deal.action === "buy") bought(r.logs, market.order, market.rates);
    else effect(r.logs, market.order, deal.action, deal.call);
    await lane.verify();
    return cost;
  }
  const moved = parseEventLogs({ abi: erc721Abi, eventName: "Transfer", logs: r.logs.filter(l => l.address.toLowerCase() === collection.toLowerCase()) });
  check(moved.length === step);
  if (step) {
    const { from, to, tokenId } = moved[0].args;
    check(from === zeroAddress && to === buyer.address && tokenId >> 216n === 0n);
    const data = encodeFunctionData({ abi: view, functionName: "ownerOf", args: [tokenId] });
    check(BigInt(String(await read("eth_call", [{ to: collection, data }, "latest"]))) === BigInt(buyer.address));
  }
  return cost;
}

export function relayOrigin(origin: string, port: number) {
  check(Number.isInteger(port) && port > 1024 && port <= 65535 && origin === "https://127.0.0.1:" + port);
  return origin;
}

// Direct TLS to the newly built gateway, no proxy, redirects, retries or browser.
async function exchange(port: number, ca: Buffer, body?: unknown,
    path = body ? relayPath : "/contracts/addresses.json", headers?: Record<string, string>) {
  const origin = relayOrigin("https://127.0.0.1:" + port, port);
  let timer: NodeJS.Timeout;
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const fail = () => reject(Error("Local Shop did not confirm the request"));
    const req = request(origin + path, {
      ca, agent: false, rejectUnauthorized: true, method: body ? "POST" : "GET",
      headers: { ...headers, "content-type": "application/json" },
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
        if (res.statusCode !== (path === tradePath ? 201 : 200) || res.headers.location || !res.complete) return fail();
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
  const { trade } = lane;
  check(!trade || (!lane.buying && isTrade(trade.id)));
  const count = trade && tradeCases[trade.id];
  const passes = trade ? [...trade.passes, lane.publication] : [];
  check(!trade || !count || (trade.tickets.length === count.trades && passes.length === count.publications &&
    new Set([...trade.tickets, ...passes]).size === count.trades + count.publications));
  check(!trade || !trade.credit === (count!.end !== "credited"));
  let order: ReturnType<typeof admission> | undefined;
  let report: "none" | "sent" | "recorded" = "none";
  let stored = 0, published = 0;
  const plan = planFor(trade?.id ?? (lane.buying ? "UC-01a" : "--prove-relay"));
  const sends = trade ? plan.filter(part => !signsTrade(part.action)).length : plan.length;
  let deal: Deal | undefined, market: Market | undefined;
  const t = terms(lane.buyer.address, lane.collection);
  const ticket = randomBytes(32).toString("hex");
  let step = 0, phase = "ready", minedHead = 0n, lastHead = 0n;
  let sig: Hex, posted: unknown, confirmed: Hex | undefined;
  const costs: Awaited<ReturnType<typeof reconcile>>[] = [];
  const close = () => { if (server.listening) server.close(); };
  // The first refusal says where it was: the page only sees that its request failed.
  const refuse = (error?: unknown) => {
    if (error && phase !== "refused") console.error("Refused while " + phase, failedAt(error));
    phase = "refused";
    close();
  };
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
      check(!!trade === !!deal);
      const tx = deal ? await inspectRelay(raw, lane.relay, step, sig, deal.call) : await inspect(raw, lane.relay, t, step, sig);
      const before = market ? await marketState(lane, market) : await snapshot(lane, step);
      check(before.balance >= tx.price * tx.limit);
      await lane.verify();
      live("checking");
      phase = "reserved";
      if (step + 1 === sends) close();
      const journal = lane.root + "/relay-" + step;
      writeFileSync(journal, tx.hash + "\n", { mode: 0o600, flag: "wx", flush: true });
      check(await lane.send(raw) === tx.hash);
      const cost = await reconcile(lane, step, tx, before, deal, market);
      live("reserved");
      minedHead = before.height + 1n;
      costs.push(cost);
      confirmed = tx.hash;
      phase = "mined";
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: tx.hash }));
    } catch (error) {
      refuse(error);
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
  // A browser resumes the same proof twice a step, once for the signature and once for its POST.
  async function* runTrade(port: number, api: number, ca: Buffer, page?: { first: TradeInput; notices: AfterPublication; pressed?: number }):
      AsyncGenerator<Hex | Record<string, unknown>, Record<string, unknown>, TradeInput> {
    check(!!page === !!lane.browserTrade);
    check(trade && count);
    phase = "checking trade";
    const book = (await exchange(port, ca)).amoy as Record<string, string>;
    const targets = contracts(t);
    check(book.MarketplaceV5.toLowerCase() === targets.market.toLowerCase() && book.MANAToken.toLowerCase() === targets.mana.toLowerCase() &&
      book.RoyaltiesManager.toLowerCase() === royalties.toLowerCase() &&
      ((count.end !== "bought" && count.end !== "credited") || book.CollectionStore?.toLowerCase() === targets.store.toLowerCase()));
    // Every trade of a case has one signer. The other person only accepts. Without a trade, the signer is who sends the one call.
    const maker = (plan.find(part => signsTrade(part.action)) ?? plan[0]).actor;
    const signer = trade.actors[maker], other = trade.actors[maker === "a" ? "b" : "a"];
    check(signer !== other);
    const terms = { ...t, id: trade.id, account: signer.address, other: other.address, token: "1", items: cartOrder.slice(0, itemsOf(trade.id)) };
    const { marketIndex, rates, balance } = await stateOf(lane, terms, 0);
    check(balance >= plan.find(part => part.cap)!.cap * feeCap);
    terms.marketIndex = marketIndex;
    market = { order: terms, rates, sent: 0, kept: [] };
    const records: ReturnType<typeof readStored>[] = [];
    let call: Call | undefined;
    const status = async (i: number, value: TradeStatus) =>
      records[i].check(await exchange(port, ca, undefined, tradePath + "/" + records[i].id), value);
    // After each publication the Shop says of every stored trade what the contract says.
    const publish = async (height: bigint) => {
      const pass = passes[published++];
      check(pass && pass !== ticket && market && !market.kept.length === !count.trades);
      await lane.verify();
      live("publishing");
      await publishHead(api, pass, height);
      for (const [i, kept] of market.kept.entries()) await status(i, kept.status);
      if (page) await page.notices(market.kept.at(-1)?.status ?? count.end);
      live("publishing");
    };
    let input = page?.first, head = 0n;

    for (const [index, part] of plan.entries()) {
      const last = index + 1 === plan.length;
      const actor = trade.actors[part.actor];
      // A refusal is final, so no step may set its phase over one.
      live(index ? "between" : "checking trade");
      phase = "checking trade";
      const before = await marketState(lane, market);
      check(!head || before.height === head);
      await lane.verify();
      live("checking trade");
      if (signsTrade(part.action)) {
        check(actor === signer && stored < count.trades);
        const request = input && message(input, signer.address);
        const now = Math.floor(Date.now() / 1000), sale = part.action === "sell-new";
        const { effective, expiration, salt } = request ? request.message.checks
          : { effective: String(now), expiration: String(now + saleSeconds), salt: toHex(randomBytes(32)) };
        const draft = sale ? sellDraft(terms, { effective, expiration, salt }, page ? page.pressed : Date.now())
          : walletDraft(terms, part.action === "listing" ? "list" : part.action as "offer" | "reprice", effective, salt, trade.deadline);
        if (request) {
          const { EIP712Domain } = envelope(terms, "market", "0x", true).types;
          same(request, { ...draft.typed, types: { EIP712Domain, ...draft.typed.types } });
        }
        const signed = await signer.signTypedData(draft.typed as never);
        live("checking trade");
        let post: TradePost, headers: Record<string, string>;
        let stage = "signed body";
        try {
          if (page) {
            input = yield signed;
            check("body" in input);
            post = input.body as TradePost;
            draft.checkPost(signed, post);
            stage = "identity headers";
            headers = input.headers;
          } else {
            post = draft.post(signed);
            stage = "identity headers";
            headers = await trade.headers(part.actor);
          }
          validIdentity(headers, post.signer);
          stage = "acceptance";
          check(await verifyTypedData({ ...draft.typed, address: signer.address, signature: signed } as never));
          const next = plan[index + 1];
          if (next) call = await (count.end === "sold" ? acceptance : cancellation)(terms, draft, post);
          stage = "reservation";
          live("checking trade");
          order = admission(trade.tickets[stored]);
          order.reserve(post, headers);
        } catch {
          console.error("Local trade refused at " + stage);
          throw Error("Local trade refused");
        }
        phase = "storing";
        const created = await exchange(port, ca, post, tradePath, headers);
        const record = readStored(created, post);
        live("storing");
        order.stored();
        check(records.every(r => r.id !== record.id));
        const hash = keccak256(signed), digest = hashTypedData(draft.typed as never);
        writeFileSync(lane.root + "/stored-trade" + (stored ? "-" + (stored + 1) : ""), JSON.stringify({ id: record.id, hash }),
          { flag: "wx", flush: true, mode: 0o600 });
        stored++;
        records.push(record);
        await status(records.length - 1, "unknown");
        await lane.verify();
        live("storing");
        const bound = trade.bind(signer.address, digest, draft.typed.message.checks.salt as Hex,
          page && part.action !== "offer" ? hash : undefined, sale ? salePrice : part.action === "reprice" ? one * 3n / 2n : one);
        phase = "ticking";
        head = lastHead = await trade.tick(record.id, Number(effective), () => !life.closing && phase === "ticking");
        live("ticking");
        market.kept.push({ bound, status: "open" });
        phase = "publishing";
        await publish(head);
        check((await marketState(lane, market)).height === head);
        live("publishing");
        phase = last ? "done" : "between";
        if (last) return created;
        if (page) input = yield created;
        continue;
      }

      check(market.sent === step && step < sends && before.balance >= part.cap * feeCap);
      const becomes = part.action === "accept" || part.action === "resale" ? "sold" as const
        : part.action === "remove" || part.action === "withdraw" ? "cancelled" as const : undefined;
      check(!becomes === !stored);
      // The page signs its payment with the one credit that the run took from the server. Nothing can sign it without a page.
      const credit = trade.credit?.use();
      if (credit) {
        check(input);
        call = await creditCall(terms, message(input, actor.address), credit, part.cap);
      } else if (!stored) call = part.action === "open-sales" ? opening(terms) : count.trades ? permission(terms) : count.end === "revoked" ? revocation(terms, part) : await direct(terms);
      check(call);
      check(call.account === actor.address);
      if (input) same(message(input, actor.address), call.asked);
      await call.check(call.data);
      deal = { action: part.action, call, becomes, credit };
      await lane.verify();
      live("checking trade");
      sig = await actor.signTypedData({ ...call.typed, primaryType: "MetaTransaction" });
      live("checking trade");
      posted = { transactionData: { from: actor.address, params: [call.target, relayData(actor.address, call.data, sig, part.packed)] } };
      if (page) {
        input = yield sig;
        check("body" in input && !Object.keys(input.headers).length);
        same(input.body, posted);
        posted = input.body;
        live("checking trade");
      }
      phase = "signed";
      const receipt = await exchange(port, ca, posted);
      await accept(receipt);
      head = lastHead = minedHead;
      if (stored || (!count.trades && last)) await publish(head);
      check((await marketState(lane, market)).height === head);
      live(step === sends ? "publishing" : "ready");
      phase = last ? "done" : "between";
      if (last) return receipt;
      if (page) input = yield receipt;
    }
    throw Error("Local trade refused");
  }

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
    if (lane.buying && step + 1 === sends) {
      phase = "publishing";
      check(api && lane.publication !== ticket);
      await lane.verify();
      live("publishing");
      await publishHead(api, lane.publication, minedHead);
      live("publishing");
    }
    relay.push({ hash: confirmed });
    phase = ++step === sends ? (trade ? "publishing" : "done") : "ready";
  }
  return {
    port: bound.port, ticket, refuse, relay, browserTrade: lane.browserTrade, credits: !!trade?.credit,
    /** Who reads its own collections in the Builder, in a case that sells a new item. */
    creator: trade && sellsItem(trade.id) ? trade.creator : undefined,
    /** `pressed`: when the person last pressed, in milliseconds. It is read once, with the first request. */
    page(port: number, api: number, notices: AfterPublication, pressed?: () => number | undefined) {
      check(trade && lane.browserTrade);
      let index = 0, proof: ReturnType<typeof runTrade>;
      return async (who: "a" | "b", input: TradeInput) => {
        try {
          const i = index;
          index = -1;
          check(i >= 0 && i < 2 * plan.length && plan[Math.floor(i / 2)].actor === who && ("params" in input) === (i % 2 === 0));
          if (i === 0) {
            live("ready");
            proof = runTrade(port, api, readFileSync(lane.root + "/cert"), { first: input, notices, pressed: pressed?.() });
          }
          const result = await (i ? proof.next(input) : proof.next());
          const last = i + 1 === 2 * plan.length;
          check(!!result.done === last);
          live(last ? "done" : i % 2 ? "between" : "checking trade");
          index = i + 1;
          return result.value;
        } catch (error) { refuse(error); throw Error("Local trade request refused"); }
      };
    },
    async ask(port: number, params: unknown[]) {
      try {
        check(lane.buying && Array.isArray(params));
        return await sign(port, params);
      } catch (error) { refuse(error); throw error; }
    },
    async reply(body: unknown, api: number) {
      try { check(lane.buying); await accept(body, api); }
      catch (error) { refuse(error); throw error; }
    },
    async verifyTrade() {
      live("done");
      check(market && (await marketState(lane, market)).height === lastHead);
      await lane.verify();
      live("done");
    },
    /** `last`: once the pages are about to close or closed. Before that, the page's report can still be on its way. */
    complete(last = false) {
      live("done");
      check(!last || !trade?.credit || report === "recorded");
      check(costs.length === sends && relay.length === sends && (!count || (stored === count.trades && published === count.publications &&
        (count.trades ? market?.kept.at(-1)?.status === count.end : market?.sent === sends && !market.kept.length))));
      return costs;
    },
    /** Takes the server's answer with the run's one credit, before the page sees it. */
    async credit(asked: unknown, answer: unknown) {
      try {
        live("ready");
        check(trade?.credit);
        await trade.credit.issue(asked, answer);
        live("ready");
      } catch (error) { refuse(error); throw error; }
    },
    /** The page tells the Shop, once, which payment used its credit. */
    submitted(body: unknown) {
      try {
        live("done");
        check(deal?.credit && report === "none");
        report = "sent";
        same(body, { salts: [deal.credit.salt], txHash: confirmed });
      } catch (error) { refuse(error); throw error; }
    },
    /** What the Shop answered to it. Only now does the report count. */
    recorded(answer: unknown) {
      try {
        live("done");
        check(report === "sent");
        same(answer, { recorded: 1 });
        report = "recorded";
      } catch (error) { refuse(error); throw error; }
    },
    /** Waits for that answer in a payment with Credits. The page sends its report after the payment, so the run can get here first. */
    async reported(ms = 30_000) {
      try {
        for (let left = ms; trade?.credit && report !== "recorded" && left > 0; left -= 100) {
          live("done");
          await sleep(100);
        }
        this.complete(true);
      } catch (error) { refuse(error); throw error; }
    },
    admitTrade(body: unknown, headers: Record<string, unknown>) {
      try {
        live("storing");
        check(order);
        return order.take(body, headers);
      } catch (error) { refuse(error); throw error; }
    },
    admit(body: unknown) {
      try {
        live("signed");
        check(isDeepStrictEqual(body, posted));
        phase = "posted";
        return ticket;
      } catch (error) { refuse(error); throw error; }
    },
    async run(port: number, api?: number) {
      try {
        check(!lane.buying);
        live("ready");
        const ca = readFileSync(lane.root + "/cert");
        if (trade) {
          check(api);
          check((await runTrade(port, api, ca).next()).done);
        } else for (let i = 0; i < plan.length; i++) {
          await sign(port);
          await accept(await exchange(port, ca, posted));
        }
        await lane.verify();
        return this.complete();
      } catch (error) { refuse(error); throw error; }
    },
  };
}
