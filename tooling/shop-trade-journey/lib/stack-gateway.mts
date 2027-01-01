import { once } from "node:events";
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as secure } from "node:https";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pins, hex, type Network } from "./stack-cache.mts";
import { relayPath } from "./stack-send.mts";
import { CallReverted, readOnly, type startStore } from "./stack-forks.mts";
import type { Lifetime } from "./stack-life.mts";
export type Store = Awaited<ReturnType<typeof startStore>>;

async function listen(life: Lifetime, server: Server) {
  server.listen(0, "127.0.0.1");
  life.own(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  server.on("close", () => life.abort(Error("Listener closed")));
  return (server.address() as { port: number }).port;
}
const local = (req: IncomingMessage) => req.headers.host === "127.0.0.1:" + req.socket.localPort &&
  req.socket.remoteAddress === "127.0.0.1";

async function body(req: IncomingMessage) {
  let text = "";
  for await (const chunk of req.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 256_000) throw Error();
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
          if (method === "eth_call" && error instanceof CallReverted)
            return { id, jsonrpc, error: { code: 3, message: "execution reverted" } };
          throw error;
        }
      }));
      res.end(JSON.stringify(Array.isArray(data) ? replies : replies[0]));
    } catch { res.writeHead(403).end(); }
  }));
}

function proxy(req: IncomingMessage, res: ServerResponse, port: number, path: string, post?: { ticket: string; data: unknown }) {
  const host = "127.0.0.1";
  const call = request({ host, port, path, method: req.method, headers: {
    "content-type": req.headers["content-type"] ?? "application/json",
    ...(post && { "x-local-proof": post.ticket }),
    "x-forwarded-host": req.headers.host!, "x-forwarded-proto": "https",
  } }, reply => {
    const headers = reply.headers;
    if (headers.location && (post || !/^\/[^/\\]/.test(headers.location))) return void res.writeHead(403).end();
    res.writeHead(reply.statusCode!, headers);
    reply.pipe(res);
  });
  call.on("error", () => res.destroy());
  if (post) call.end(JSON.stringify(post.data));
  else req.pipe(call);
}

export async function gateway(life: Lifetime, root: string, reads: number, api: number, web: number | undefined, revision: string, gate?: Store["gate"]) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "tls", "-out", "cert"], { cwd: root, stdio: "ignore" });
  const server = secure({ key: readFileSync(root + "/tls"), cert: readFileSync(root + "/cert") }, async (req, res) => {
    const origin = "https://" + req.headers.host;
    const url = req.url!, path = url.split("?")[0];
    if (gate && path === relayPath) {
      try {
        if (!local(req) || req.headers.origin || req.method !== "POST" || url !== relayPath) throw Error();
        const data = await body(req);
        return proxy(req, res, api, relayPath, { data, ticket: gate.admit(data) });
      } catch {
        gate.refuse();
        return void res.writeHead(403).end();
      }
    }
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
    if (path.startsWith("/feature-flags/")) return void json({ flags: { "dapps-shop-marketplace-features": true }, variants: {} });
    const target = /^\/(shop-api|marketplace-api|lambdas|v1|contracts|content|price|profile-images)\//.test(path) ? api : web;
    if (!target && !rpc) return void res.writeHead(403).end();
    proxy(req, res, rpc ? reads : target!, rpc ? url.slice(4) : url);
  });
  return listen(life, server as unknown as Server);
}
