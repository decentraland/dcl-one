import { isDeepStrictEqual } from "node:util";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { once } from "node:events";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as secure } from "node:https";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pins, hex, type Network } from "./stack-cache.mts";
import { tradePath } from "./stack-intent.mts";
import { relayPath } from "./stack-send.mts";
import { creditPaths, creditTopup } from "./stack-credits.mts";
import { CallReverted, readOnly, type startStore } from "./stack-forks.mts";
import { ReadFailure, type ReadCheck, type Lifetime } from "./stack-life.mts";
export type Store = Awaited<ReturnType<typeof startStore>>;

/** The switches that are on. `store`: also My Store, which only a case with a creator opens. */
export const flagsFixture = (store = false) => ({ flags: { "dapps-shop-marketplace-features": true, ...(store && { "dapps-shop-my-store": true }) }, variants: {} });
// Sites appends the requested filename. Keep that suffix in the fragment, outside the JSON.
export const flagsSource = (store = false) => "data:application/json," + encodeURIComponent(JSON.stringify(flagsFixture(store))) + "#";

export function requireFlags(env: NodeJS.ProcessEnv, store = false) {
  if (env.FEATURE_FLAGS_URL !== flagsSource(store)) throw Error("Missing or altered local flags");
}

async function listen(life: Lifetime, server: Server, port = 0) {
  server.listen(port, "127.0.0.1");
  life.own(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  server.on("close", () => life.abort(Error("Listener closed")));
  return (server.address() as { port: number }).port;
}
const local = (req: IncomingMessage) => req.headers.host === "127.0.0.1:" + req.socket.localPort &&
  req.socket.remoteAddress === "127.0.0.1";

async function body(req: IncomingMessage, limit = 256_000) {
  let text = "";
  for await (const chunk of req.setEncoding("utf8")) {
    text += chunk;
    if (Buffer.byteLength(text) > limit) throw Error();
  }
  return JSON.parse(text);
}

// The unused Ethereum catalogue has no collections. Its publication still follows the pinned head.
function graph({ query, variables }: { query: string; variables: any }) {
  const { block, hash } = pins.sepolia;
  if (!query.includes("_meta") || /mutation|subscription/.test(query)) throw Error();
  if (!query.includes("block:")) return { data: { _meta: { block: { number: block + 12 } } } };
  if ((variables.hash ?? variables.block?.hash) !== hash) throw Error();
  return { data: { _meta: { block: { number: block, hash } }, collections: [], items: [] } };
}

export function endpoint(life: Lifetime, store: Pick<Store, Network>) {
  return listen(life, createServer(async (req, res) => {
    try {
      if (!local(req) || req.method !== "POST" || req.headers.origin) throw Error();
      const net = req.url === "/amoy" ? "amoy" : req.url === "/sepolia" ? "sepolia" : null;
      const data = await body(req);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/graph/sepolia") return void res.end(JSON.stringify(graph(data)));
      if (!net) throw Error();
      const pin = pins[net].block;
      const read = readOnly(store[net]);
      const replies = await Promise.all([].concat(data).map(async ({ method, params = [], id, jsonrpc }: any) => {
        if (jsonrpc !== "2.0" || !Array.isArray(params) || !Number.isSafeInteger(id)) throw Error();
        // Only events from this lane belong to its index.
        if (method === "eth_getTransactionByBlockNumberAndIndex" && !(Number(params[0]) > pin)) throw Error();
        if (method === "eth_getLogs") {
          if (Number(params[0].toBlock) <= pin) return { id, jsonrpc, result: [] };
          if (Number(params[0].fromBlock) <= pin) params[0].fromBlock = hex(pin + 1);
        }
        try {
          return { id, jsonrpc, result: await read(method, params) };
        } catch (error) {
          // A missing domainSeparator() reverts. The relay can then try getDomainSeperator().
          if ((method === "eth_call" || method === "eth_estimateGas") && error instanceof CallReverted)
            return { id, jsonrpc, error: { code: 3, message: "execution reverted" } };
          throw error;
        }
      }));
      res.end(JSON.stringify(Array.isArray(data) ? replies : replies[0]));
    } catch { res.writeHead(403).end(); }
  }));
}

function proxy(req: IncomingMessage, res: ServerResponse, port: number, path: string, post?: { ticket?: string; data: unknown; browser?: Store["gate"]; credit?: NonNullable<Store["gate"]>; take?: (answer: unknown) => void | Promise<void> }, signed = false) {
  const host = "127.0.0.1";
  const identity = (signed || path === tradePath || path.split("?")[0] === "/notifications/notifications" || path === "/shop-api/v1/purchase-offers") ?
    Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^x-identity-(timestamp|metadata|auth-chain-[0-2])$/.test(k))) : {};
  const call = request({ host, port, path, method: req.method, headers: {
    ...identity,
    "content-type": req.headers["content-type"] ?? "application/json",
    ...(post?.ticket && { "x-local-proof": post.ticket }),
    "x-forwarded-host": req.headers.host!, "x-forwarded-proto": "https",
  } }, reply => {
    const headers = reply.headers;
    const gate = post?.browser;
    if (gate) {
      void (async () => {
        if (headers.location || reply.statusCode !== 200) throw Error();
        const value = await body(reply);
        await gate.reply(value, port);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      })().catch(error => { gate.refuse(error); res.writeHead(403).end(); });
      return;
    }
    const { credit, take } = post ?? {};
    if (credit && take) {
      // The guard takes the one credit before the page can sign with it, and the Shop's answer to the page's report.
      void (async () => {
        if (headers.location || reply.statusCode !== 200) throw Error();
        const value = await body(reply);
        await take(value);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      })().catch(error => { credit.refuse(error); res.writeHead(403).end(); });
      return;
    }
    if (headers.location && (post || !/^\/[^/\\]/.test(headers.location))) return void res.writeHead(403).end();
    res.writeHead(reply.statusCode!, headers);
    reply.pipe(res);
  });
  call.on("error", error => { post?.browser?.refuse(error); post?.credit?.refuse(error); res.destroy(); });
  if (post) call.end(JSON.stringify(post.data));
  else req.pipe(call);
}

const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
export const polygonMana: Hex = JSON.parse(readFileSync(registry, "utf8")).matic.MANAToken;

export function denyBalance(input: unknown, account: Hex, source: "browser balance" | "gateway balance") {
  const { id, method, params } = input as { id: number; method: string; params: [{ to: string; data: string }] };
  if (!Number.isSafeInteger(id)) throw new ReadFailure(source, "id");
  if (method !== "eth_call") throw new ReadFailure(source, "RPC method");
  const { to, data } = params[0];
  if (typeof to !== "string" || to.toLowerCase() !== polygonMana.toLowerCase()) throw new ReadFailure(source, "token");
  const expected = encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (typeof data !== "string" || !data.startsWith(expected.slice(0, 10))) throw new ReadFailure(source, "selector");
  if (data !== expected) throw new ReadFailure(source, "account");
  if (!isDeepStrictEqual(input, { id, jsonrpc: "2.0", method: "eth_call", params: [{ to, data }, "latest"] }))
    throw new ReadFailure(source, "parameters");
  return { id, jsonrpc: "2.0", error: { code: -32000, message: "Unavailable locally" } };
}

const issued = new WeakMap<Store, { port: number; ca: Buffer }>();
export function laneCertificate(store: Store, port: number) {
  const issuedTo = issued.get(store);
  if (!issuedTo || issuedTo.port !== port || !readFileSync(store.root + "/cert").equals(issuedTo.ca))
    throw Error("Wrong local certificate");
  return Buffer.from(issuedTo.ca);
}

export type LocalReads = { store: Store; refused: number; pictures: number; signedIn: boolean };

function privatePath(path: string) {
  try {
    for (let i = 0; i < 4; i++) {
      const normalized = new URL(path, "https://127.0.0.1/").pathname;
      if (/^\/+local(?:\/|$)/i.test(normalized)) return true;
      if (!path.includes("%")) return false;
      path = decodeURIComponent(path);
    }
  } catch { return true; }
  return true;
}

export async function gateway(life: Lifetime, root: string, reads: number, api: number, site: number | undefined | (() => number | undefined), revision: string, gate?: Store["gate"], readsOnly?: LocalReads, reservedPort = 0) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "tls", "-out", "cert"], { cwd: root, stdio: "ignore" });
  const ca = readFileSync(root + "/cert");
  const server = secure({ key: readFileSync(root + "/tls"), cert: ca }, async (req, res) => {
    const origin = "https://" + req.headers.host;
    // A sale made before the pages open has no Sites server yet. Once there is one, its guard takes nothing more.
    const web = typeof site === "function" ? site() : site;
    const url = req.url!, path = url.split("?")[0];
    if (gate && path === tradePath && req.method !== "GET") {
      try {
        if ((web && !gate.browserTrade) || !local(req) || url !== tradePath || req.method !== "POST" ||
            req.headers["content-type"] !== "application/json" || Object.entries(req.headersDistinct).some(([k, v]) =>
              v?.length !== 1 || !/^(?:host|content-type|connection|content-length|transfer-encoding|x-identity-(?:timestamp|metadata|auth-chain-[0-2]))$/.test(k)))
          throw Error();
        const data = await body(req, 8192);
        return proxy(req, res, api, tradePath, { data, ticket: gate.admitTrade(data, req.headers) });
      } catch (error) {
        gate.refuse(error);
        return void res.writeHead(403).end();
      }
    }
    if (privatePath(path) || req.headers["x-local-proof"] !== undefined) return void res.writeHead(403).end();
    if (readsOnly && (path.startsWith("/rpc/polygon") || path.startsWith("/lambdas/collections/contents/"))) {
      const source = path.startsWith("/rpc/polygon") ? "gateway balance" : "gateway picture";
      const fail = (check: ReadCheck) => new ReadFailure(source, check);
      try {
        const { store } = readsOnly;
        if (!local(req)) throw fail(req.socket.remoteAddress === "127.0.0.1" ? "host" : "peer");
        if (req.headers.origin && req.headers.origin !== origin) throw fail("origin");
        const thumbnails = ["0", "1"].slice(0, store.items).map(id => "/lambdas/collections/contents/urn:decentraland:amoy:collections-v2:" +
          store.collection.toLowerCase() + ":" + id + "/thumbnail");
        if (!(source === "gateway balance" ? ["/rpc/polygon"] : thumbnails).includes(path)) throw fail("path");
        if (url !== path) throw fail("query");
        if (source === "gateway balance") {
          if (req.method !== "POST") throw fail("method");
          if (!readsOnly.signedIn) throw fail("before login");
          const denied = denyBalance(await body(req), store.buyer.address, source);
          readsOnly.refused++;
          return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(denied));
        }
        if (req.method !== "GET") throw fail("method");
        readsOnly.pictures++;
        return void res.writeHead(200, { "Content-Type": "image/gif" }).end(
          Buffer.from("R0lGODlhAQABAIAAAOlFRf///ywAAAAAAQABAAACAUwAOw==", "base64"));
      } catch (error) {
        life.abort(error instanceof ReadFailure ? error : fail("body"));
        return void res.writeHead(403).end();
      }
    }
    if (gate && path === relayPath) {
      try {
        const browser = web && !gate.browserTrade;
        if (!local(req) || req.headers.origin !== (browser ? origin : undefined) ||
            req.method !== "POST" || url !== relayPath) throw Error();
        const data = await body(req);
        return proxy(req, res, api, relayPath, { data, ticket: gate.admit(data), browser: browser ? gate : undefined });
      } catch (error) {
        gate.refuse(error);
        return void res.writeHead(403).end();
      }
    }
    if (web && gate && path.startsWith("/notifications")) {
      if (!local(req) || req.method !== "GET" || path !== "/notifications/notifications" ||
          (req.headers.origin && req.headers.origin !== origin) || !req.headers["x-identity-auth-chain-0"])
        return void res.writeHead(403).end();
      return proxy(req, res, api, url);
    }
    if (gate?.credits && Object.values<string>(creditPaths).includes(path)) {
      try {
        // The card is the case's own request, and the other two are the page's.
        const card = path === creditPaths.card;
        if (!local(req) || req.method !== "POST" || url !== path || req.headers.origin !== (card ? undefined : origin) ||
            !req.headers["x-identity-auth-chain-0"]) throw Error();
        const data = await body(req, 8192);
        if (card && !isDeepStrictEqual(data, { credits: creditTopup })) throw Error();
        if (path === creditPaths.submitted) gate.submitted(data);
        return proxy(req, res, api, path, card ? { data } : { data, credit: gate,
          take: path === creditPaths.batch ? answer => gate.credit(data, answer) : answer => gate.recorded(answer) }, true);
      } catch (error) {
        gate.refuse(error);
        return void res.writeHead(403).end();
      }
    }
    if (gate?.creator && /^\/builder-api(?:\/|$)/.test(path)) {
      // The creator's own two lists, and nothing else of the Builder.
      const own = "/builder-api/v1/" + gate.creator.toLowerCase();
      if (!local(req) || req.method !== "GET" || ![own + "/collections?is_published=true", own + "/items"].includes(url) ||
          (req.headers.origin && req.headers.origin !== origin) || !req.headers["x-identity-auth-chain-0"])
        return void res.writeHead(403).end();
      return proxy(req, res, api, url, undefined, true);
    }
    // What A reads of its own Credits is signed.
    const own = !!gate?.credits && req.method === "GET" && /^\/(?:credits|shop-api\/v1\/(?:users|credit-authorizations))\//.test(path);
    const rpc = /^\/rpc\/(sepolia|amoy)$/.test(url);
    const post = rpc || ["/shop-api/v1/purchase-offers", "/shop-api/v1/profiles/faces", "/content/entities/active"].includes(path);
    if (!local(req) || (req.headers.origin && req.headers.origin !== origin) || !/^\/[^/\\]/.test(url) ||
        !(req.method === "GET" || req.method === "HEAD" || (req.method === "POST" && post)))
      return void res.writeHead(403).end();
    const json = (v: unknown) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(v));
    if (path === "/about") return void json({ configurations: { networkId: 11155111, globalScenesUrn: [], scenesUrn: [] },
      content: { commitHash: revision, healthy: true, publicUrl: origin + "/content" },
      lambdas: { healthy: true, publicUrl: origin + "/lambdas" } });
    if (path === "/lambdas/status") return void json({ currentTime: Date.now() });
    if (path.startsWith("/feature-flags/")) return void json(flagsFixture(!!gate?.creator));
    const target = /^\/(shop-api|marketplace-api|lambdas|v1|contracts|content|price|profile-images)\//.test(path) || own ? api : web;
    if (!target && !rpc) return void res.writeHead(403).end();
    proxy(req, res, rpc ? reads : target!, rpc ? url.slice(4) : url, undefined, own);
  });
  const port = await listen(life, server as unknown as Server, reservedPort);
  if (readsOnly) {
    issued.set(readsOnly.store, { port, ca });
    life.own(() => issued.delete(readsOnly.store));
  }
  return port;
}
