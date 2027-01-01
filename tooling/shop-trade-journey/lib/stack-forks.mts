import { spawn } from "node:child_process";
import { profile, type Lifetime } from "./stack-life.mts";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { cleanRevision } from "../build-local.mts";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { anchors, cacheFolder, hex, pins, replay, type Network } from "./stack-cache.mts";
import { forkSource, localEndpoint } from "./stack-source.mts";
import { fixtureReads, item, provision, type Rpc } from "./stack-store.mts";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { disposableWallets } from "./cancelled-gate.mts";

export function anvilArgs(net: Network, url: string, ipc: string) {
  const { chain, block } = pins[net];
  return ["--quiet", "--host", "127.0.0.1", "--no-cors", "--port", "0", "--gas-price", net === "sepolia" ? "10000000000" : "70000000000", "--accounts", "0", "--ipc", ipc,
    "--chain-id", String(chain), "--fork-url", localEndpoint(url, Number(new URL(url).port)),
    "--fork-block-number", String(block), "--no-storage-caching", "--retries", "0"];
}

const reads = new Set([
  "web3_clientVersion", "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash",
  "net_version", "eth_getLogs", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt",
  "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getTransactionByBlockNumberAndIndex", "eth_call", "eth_estimateGas", "eth_getBlockReceipts",
  "eth_gasPrice", "eth_feeHistory", "eth_maxPriorityFeePerGas", "eth_syncing",
]);
export function readOnly(rpc: Rpc): Rpc {
  return async (method, params) => {
    if (!reads.has(method)) throw Error("The case may only read from the fork");
    return rpc(method, params);
  };
}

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
      if (!reply || reply.id !== 1 || reply.jsonrpc !== "2.0" || reply.error || !("result" in reply)) return fail();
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

async function start(net: Network, root: string, lookup: ReturnType<typeof replay>, life?: Lifetime) {
  const home = mkdtempSync(join(root, net + "-"));
  const ipc = join(home, "node.ipc");
  const source = await forkSource(net, lookup);
  life?.own(source.close);
  const args = anvilArgs(net, source.url, ipc);
  const child = spawn(life ? "/usr/bin/sandbox-exec" : "anvil",
    life ? ["-p", profile(Number(new URL(source.url).port)), "anvil", ...args] : args, {
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: "ignore",
  });
  life?.watch(child, net);
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  async function close() {
    source.close();
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  }
  try {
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
    return { close, read, rpc };
  } catch (error) {
    await close();
    throw error;
  }
}

export function laneAccounts(folder: string) {
  if (Object.keys(process.env).some(k => k.startsWith("E2E_"))) throw Error("Unexpected wallet configuration");
  const read = (file: string) => {
    const path = join(cacheFolder(folder), file);
    if (!lstatSync(path).isFile()) throw Error("Private wallet exclusions required");
    return readFileSync(path, "utf8").trimEnd();
  };
  const env = { E2E_LOCAL_DENY_WALLETS: read("exclude"), E2E_LOCAL_DENY_WALLETS_SHA256: read("exclude.sha256") };
  const fresh = () => privateKeyToAccount(generatePrivateKey());
  const actors = { a: fresh(), b: fresh(), treasury: fresh(), curator: fresh(), relay: fresh() };
  const addresses = Object.values(actors).map(a => a.address);
  if (new Set(addresses).size !== addresses.length || !disposableWallets(env, addresses))
    throw Error("Invalid exclusion list or excluded wallet");
  return { actors, addresses, env };
}

type Options = { cache: string; exclusions: string; revision: string };
export async function startStore(opts: Options, life?: Lifetime) {
  if (Object.keys(opts).sort().join() !== "cache,exclusions,revision") throw Error("Invalid stack options");
  if (!opts.revision || opts.revision !== cleanRevision()) throw Error("Wrong stack revision");
  const lane = laneAccounts(opts.exclusions);
  const creator = lane.actors.treasury.address;
  const fresh = [...lane.addresses, item(creator).collection];
  const root = mkdtempSync(join(realpathSync(tmpdir()), "shop-"));
  const stops: (() => Promise<void>)[] = [];
  const close = async () => { await Promise.all(stops.map(stop => stop())); };
  let setup = true;
  try {
    async function fork(net: Network) {
      const pinned = replay(opts.cache, net);
      const header = pinned("eth_getBlockByNumber", [hex(pins[net].block), false]) as { timestamp: string };
      const node = await start(net, root, fixtureReads(net, fresh, pinned, Number(header.timestamp)), life);
      stops.push(node.close);
      return node;
    }
    const amoy = await fork("amoy");
    const sepolia = await fork("sepolia");
    const verify = async () => {
      await proveNode("amoy", amoy.rpc);
      await proveNode("sepolia", sepolia.rpc);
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
      owners => disposableWallets(lane.env, owners));
    setup = false;
    await verify();
    return { root, lane, collection, verify, close, amoy: amoy.read, sepolia: sepolia.read };
  } catch (error) {
    await close();
    throw error;
  }
}
