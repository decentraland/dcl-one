import { spawn } from "node:child_process";
import { contained, Lifetime } from "./stack-life.mts";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { cleanRevision } from "../build-local.mts";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { anchors, cacheFolder, hex, isPinnedHash, pins, replay, type Network, type Read } from "./stack-cache.mts";
import { forkSource, localEndpoint } from "./stack-source.mts";
import { writeGate } from "./stack-send.mts";
import { isTrade, itemsOf, sellsItem, tradeCases, type TradeId } from "./stack-plan.mts";
import { signedHeaders } from "./signed.mts";
import { walletDeadline, clockStep, tradePath } from "./stack-intent.mts";
import { nativeBaseline, addBeacon, word, tradeSlots, fixtureReads, settingsSlots, fundProof, item, provision, type Rpc } from "./stack-store.mts";
import { creditSlots, oneCredit, signerSlot } from "./stack-credits.mts";
import { proveTolerance } from "./stack-trade-cache.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { disposableWallets } from "./cancelled-gate.mts";

export function anvilArgs(net: Network, url: string, ipc: string, buying = false) {
  const { chain, block } = pins[net];
  return ["--quiet", "--host", "127.0.0.1", "--no-cors", "--port", "0", "--gas-price", net === "sepolia" ? "10000000000" : "70000000000", "--accounts", "0", "--ipc", ipc,
    // The local purchase needs a finalized header without reopening setup to mine empty blocks.
    ...(buying && net === "amoy" ? ["--slots-in-an-epoch", "0"] : []),
    "--chain-id", String(chain), "--fork-url", localEndpoint(url, Number(new URL(url).port)),
    "--fork-block-number", String(block), "--no-storage-caching", "--retries", "0"];
}

const reads = new Set([
  "web3_clientVersion", "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "net_version", "eth_getLogs", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt",
  "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getTransactionByBlockNumberAndIndex", "eth_call", "eth_estimateGas", "eth_getBlockReceipts",
  "eth_gasPrice", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_syncing",
]);
export const mayRead = (method: unknown) => typeof method === "string" && reads.has(method);
export function readOnly(rpc: Rpc): Rpc {
  return async (method, params) => {
    if (!mayRead(method)) throw Error("The case may only read from the fork");
    return rpc(method, params);
  };
}

export class CallReverted extends Error {}

function request(path: string, method: string, params: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const fail = () => { socket.destroy(); reject(Error("Fork RPC failed for " + method)); };
    socket.on("error", fail).on("end", fail).setTimeout(15_000, fail);
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    let text = "";
    socket.setEncoding("utf8").on("data", chunk => {
      text += chunk;
      if (text.length > 16_000_000) return fail();
      let reply;
      try { reply = JSON.parse(text); } catch { return; }
      if (!reply || reply.id !== 1 || reply.jsonrpc !== "2.0") return fail();
      if ((method === "eth_call" || method === "eth_estimateGas") && reply.error?.code === 3 && !("result" in reply)) {
        socket.destroy();
        return reject(new CallReverted());
      }
      if (reply.error || !("result" in reply)) return fail();
      socket.destroy();
      resolve(reply.result);
    });
  });
}

export async function proveNode(net: Network, rpc: Rpc) {
  const pin = pins[net];
  const version = await rpc("web3_clientVersion", []);
  const info = await rpc("anvil_nodeInfo", []) as { currentBlockNumber?: unknown };
  const chain = await rpc("eth_chainId", []);
  const block = await rpc("eth_getBlockByNumber", [hex(pin.block), false]) as { hash: string; number: string };
  if (typeof version !== "string" || !/^anvil(\/|$)/i.test(version) || !info?.currentBlockNumber ||
      chain !== hex(pin.chain) || block?.hash !== pin.hash || block.number !== hex(pin.block)) throw Error("Unexpected fork");
}

async function start(net: Network, root: string, lookup: ReturnType<typeof replay>, life: Lifetime, buying: boolean) {
  const home = mkdtempSync(join(root, net + "-"));
  const ipc = join(home, "node.ipc");
  const source = await forkSource(net, lookup);
  life.own(source.close);
  const args = anvilArgs(net, source.url, ipc, buying);
  const child = spawn(...contained([Number(new URL(source.url).port)], "anvil", ...args), {
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: "ignore",
  });
  life.watch(child, net);
  await once(child, "spawn");
  for (let i = 0; i < 300 && !existsSync(ipc) && child.exitCode === null; i++) {
    source.check();
    await sleep(50);
  }
  const inode = lstatSync(ipc).ino;
  function owned(stopping: boolean) {
    if (!stopping) source.check();
    const stat = lstatSync(ipc);
    if (child.exitCode !== null || child.signalCode || !stat.isSocket() || realpathSync(ipc) !== ipc || stat.ino !== inode)
      throw Error("Fork unavailable");
  }
  const rpc: Rpc = async (method, params) => {
    // A missed read must not strand impersonation. Still require the original child and socket.
    const stopping = method === "anvil_stopImpersonatingAccount";
    owned(stopping);
    const reply = await request(ipc, method, params);
    owned(stopping);
    return reply;
  };
  await proveNode(net, rpc);
  const read = readOnly(async (method, params) => {
    if (method === "eth_getBlockByNumber" && Object.hasOwn(anchors[net], String(params[0])))
      return lookup(method, params);
    return rpc(method, params);
  });
  return { read, rpc };
}

/** Starts one offline fork on the saved values and one more, held only in memory, and checks that the deployed code reads it. */
export async function proveUnsaved(cache: string, [asked, value]: [Read, unknown]) {
  const life = new Lifetime(), pinned = replay(cache, "amoy");
  await life.run(async () => {
    const fork = await start("amoy", life.createRoot(), (method, params) => method === asked.method && params.length === asked.params.length &&
      String(params[0]).toLowerCase() === asked.params[0] && BigInt(String(params[1])) === BigInt(String(asked.params[1])) &&
      (params[2] === asked.params[2] || params[2] === "latest" || isPinnedHash("amoy", params[2])) ? value : pinned(method, params), life, false);
    await proveTolerance(fork.read);
  });
}

function freshLane(folder: string, simulated = false) {
  if (Object.keys(process.env).some(k => k.startsWith("E2E_"))) throw Error("Unexpected wallet configuration");
  const read = (file: string) => {
    const path = join(cacheFolder(folder), file);
    if (!lstatSync(path).isFile()) throw Error("Private wallet exclusions required");
    return readFileSync(path, "utf8").trimEnd();
  };
  const env = { E2E_LOCAL_DENY_WALLETS: read("exclude"), E2E_LOCAL_DENY_WALLETS_SHA256: read("exclude.sha256") };
  const fresh = () => privateKeyToAccount(generatePrivateKey());
  const a = generatePrivateKey(), b = generatePrivateKey();
  const email = simulated ? generatePrivateKey() : undefined;
  // Keep no relay signer in the launcher. The address conversion uses a temporary hex value.
  const secret = randomBytes(32);
  const relay = { address: privateKeyToAddress(`0x${secret.toString("hex")}`) };
  const actors = { a: privateKeyToAccount(a), b: privateKeyToAccount(b), treasury: fresh(), curator: fresh(), relay,
    ...(email && { email: privateKeyToAccount(email) }) };
  const addresses = Object.values(actors).map(a => a.address);
  if (new Set(addresses).size !== addresses.length || !disposableWallets(env, addresses))
    throw Error("Invalid exclusion list or excluded wallet");
  return { lane: { actors, addresses, env }, secret, inboxes: { a, b: email ?? b } };
}

export function laneAccounts(folder: string) {
  const { lane, secret } = freshLane(folder);
  secret.fill(0);
  return lane;
}

const emailStores = new WeakSet<object>();
export function requireEmailStore(store: Awaited<ReturnType<typeof startStore>>) {
  if (!emailStores.has(store) || !store.lane.actors.email || store.buyer !== store.lane.actors.email ||
      !disposableWallets(store.lane.env, [store.buyer.address])) throw Error("Outside the local email lane");
}

type Options = { cache: string; exclusions: string; revision: string };
export async function startStore(opts: Options, life: Lifetime, proof = false, buying = false, simulated = false,
    trade?: TradeId, browserTrade = false, looking = false, bells = false) {
  if (Object.keys(opts).sort().join() !== "cache,exclusions,revision") throw Error("Invalid stack options");
  if (!opts.revision || opts.revision !== cleanRevision()) throw Error("Wrong stack revision");
  if (browserTrade && !trade) throw Error("Missing browser trade");
  if (simulated && !buying) throw Error("Local purchase required");
  if (buying && !proof) throw Error("The purchase needs the guarded relay");
  if (trade !== undefined && (!proof || buying || !isTrade(trade))) throw Error("Invalid local trade");
  if (bells && (!trade || browserTrade)) throw Error("The bells need a sale without a browser");
  const deadline = trade ? walletDeadline() : 0;
  const { lane, secret, inboxes } = freshLane(opts.exclusions, simulated);
  if (!proof) secret.fill(0);
  life.own(() => secret.fill(0));
  if (looking && proof) throw Error("A search can't have a relay");
  const items = itemsOf(looking ? "UC-35a" : trade);
  const sells = !!trade && sellsItem(trade);
  const creator = (buying || sells ? lane.actors.a : lane.actors.treasury).address;
  const fresh = [...lane.addresses, item(creator, items, sells).collection];
  const given = trade && tradeCases[trade];
  const holders = given && { seller: lane.actors[given.seller].address, buyer: lane.actors[given.buyer].address, permitted: given.permitted, trades: given.trades,
    cart: given.end === "bought", gives: given.end === "revoked", credits: given.end === "credited", sells };
  // The key that signs the run's one credit. Like the relay's, it goes only through the Shop's private pipe.
  const creditSecret = holders?.credits ? randomBytes(32) : undefined;
  life.own(() => creditSecret?.fill(0));
  const signer = creditSecret && privateKeyToAddress(`0x${creditSecret.toString("hex")}`);
  if (signer && (fresh.some(a => a.toLowerCase() === signer.toLowerCase()) || !disposableWallets(lane.env, [signer]))) throw Error("Invalid Credits signer");
  const credits = signer && holders && { slots: creditSlots(holders.buyer, signer),
    one: oneCredit({ account: holders.buyer, signer, items: ["0", "1"].slice(0, items).map(id => fresh.at(-1)!.toLowerCase() + ":" + id) }) };
  const own = trade && holders && tradeSlots(trade, holders, creator);
  const slots = own && credits ? { ...own, target: (key: Hex) => credits.slots.target(key) ?? own.target(key) } : own;
  const root = life.createRoot();
  const clock = new Set<bigint>();
  const finality = buying || !!trade;
  let setup = true;
  async function fork(net: Network) {
    const pinned = replay(opts.cache, net);
    const header = pinned("eth_getBlockByNumber", [hex(pins[net].block), false]) as { timestamp: string };
    return start(net, root, fixtureReads(net, fresh, pinned, Number(header.timestamp), proof, finality, trade ? clock : undefined,
      net === "amoy" ? slots : undefined, net === "sepolia" && holders?.gives ? settingsSlots(holders.seller) : undefined), life, finality);
  }
  const amoy = await fork("amoy");
  const sepolia = await fork("sepolia");
  let baseline: (() => Promise<void>) | undefined;
  const verify = async () => {
    await proveNode("amoy", amoy.rpc);
    await proveNode("sepolia", sepolia.rpc);
    await baseline?.();
  };
  const change: Rpc = async (method, params) => {
    if (!setup) throw Error("Setup is closed");
    if (method !== "anvil_stopImpersonatingAccount") await verify();
    return amoy.rpc(method, params);
  };
  await verify();
  for (const node of [amoy, sepolia]) await node.rpc("anvil_setBlockTimestampInterval", [1]);
  await sepolia.rpc("anvil_mine", ["0xc", "0x1"]);
  const collection = await provision(amoy.read, change, creator, lane.actors.curator.address,
    owners => disposableWallets(lane.env, owners),
    holders, items);
  const { b, relay, email } = lane.actors;
  const buyer = email ?? b;
  if (proof) await fundProof(change, holders?.buyer ?? buyer.address, relay.address, credits || sells ? 0 : items);
  if (signer) await change("anvil_setStorageAt", [AMOY_CREDITS_MANAGER, signerSlot(signer), word(1)]);
  if (sells) await proveTolerance(amoy.read);
  setup = false;
  await verify();
  if (trade) baseline = await nativeBaseline(root, amoy.read, [lane.actors.a, b].map(({ address }) => ({ address, nonce: holders?.gives && address === holders.seller ? 3 : Number(given?.permitted || (holders?.cart && address === holders.buyer)) })));
  // The Shop takes one ticket for each trade, then one for each publication before the last.
  const passes = given ? Array.from({ length: given.trades + given.publications - 1 }, () => randomBytes(32)) : [];
  const tickets = passes.map(pass => pass.toString("hex"));
  let ticking = () => false;
  const advance = clockStep(root, amoy.rpc, second => addBeacon(clock, second), () => ticking(), given?.trades);
  const publication = randomBytes(32).toString("hex");
  const gate = proof ? await writeGate(life, {
    root, buyer, relay: relay.address, collection, buying, browserTrade, publication, verify, read: amoy.read,
    trade: trade && slots && {
      bind: slots.bind,
      ...(credits && { credit: { use: credits.one.use, async issue(asked: unknown, answer: unknown) {
        const credit = await credits.one.issue(asked, answer);
        credits.slots.bind(credit);
        return credit;
      } } }),
      id: trade, actors: { a: lane.actors.a, b: lane.actors.b }, creator, deadline,
      tickets: tickets.slice(0, given!.trades), passes: tickets.slice(given!.trades),
      headers: actor => signedHeaders(inboxes[actor], "POST", tradePath, Date.now(),
        { signer: "dcl:marketplace", intent: "dcl:create-trade" }),
      async tick(id, effective, active) {
        if (setup || !active()) throw Error("Local clock refused");
        await verify();
        ticking = active;
        const height = await advance(id, effective);
        await verify();
        return height;
      },
    },
    send: raw => amoy.rpc("eth_sendRawTransaction", [raw]),
  }) : undefined;
  let supplied = false;
  function supply(pipe: NodeJS.WritableStream) {
    if (!gate || supplied || life.closing) throw Error("No relay for this run");
    supplied = true;
    const bytes = Buffer.concat([...passes, Buffer.from(gate.ticket, "hex"), Buffer.from(publication, "hex"), secret, ...(creditSecret ? [creditSecret] : [])]);
    secret.fill(0);
    creditSecret?.fill(0);
    pipe.end(bytes, () => bytes.fill(0));
  }
  Object.freeze(lane.actors);
  const store = Object.freeze({ root, items, lane: Object.freeze(lane), buyer, collection, verify,
    inboxes: buying || browserTrade || bells ? inboxes : undefined, amoy: amoy.read, sepolia: sepolia.read, gate, supply });
  if (email) {
    emailStores.add(store);
    life.own(() => emailStores.delete(store));
  }
  return store;
}
