import { once } from "node:events";
import { createServer } from "node:http";
import type { Network, replay } from "./stack-cache.mts";

export function localEndpoint(url: string, port: number) {
  if (!Number.isInteger(port) || port <= 1024 || port > 65535 || url !== "http://127.0.0.1:" + port)
    throw Error("Unexpected fork source");
  return url;
}

// Only log the public coordinates of a read. Never include a request body or a provider error.
function reportMiss(net: Network, method: string, params: unknown[]) {
  const hex = (value: unknown, length: number) => typeof value === "string" &&
    /^0x[0-9a-f]{1,64}$/i.test(value) && (!length || value.length === length + 2) ? value : "?";
  if (["eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt"].includes(method)) {
    const slot = method === "eth_getStorageAt" ? " slot " + hex(params[1], 0) : "";
    console.error(net, "cache miss", method, hex(params[0], 40) + slot);
  } else if (method === "eth_getBlockByNumber" || method === "eth_getBlockByHash") {
    console.error(net, "cache miss", method, hex(params[0], 0));
  }
}

/** One private read listener per fork. There is no upstream transport on a miss. */
export async function forkSource(net: Network, lookup: ReturnType<typeof replay>) {
  let failed = false;
  function check() {
    if (failed) throw Error(net + " pinned state unavailable");
  }
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    const deny = () => res.writeHead(403, { connection: "close" }).end();
    if (req.method !== "POST" || req.url !== "/" || req.headers.origin !== undefined ||
        req.headers.host !== "127.0.0.1:" + req.socket.localPort || req.socket.remoteAddress !== "127.0.0.1") {
      deny();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 16_384) throw Error();
      }
      check();
      const { id, method, params = method === "eth_chainId" ? [] : undefined, jsonrpc } = JSON.parse(body);
      if (jsonrpc !== "2.0" || !Number.isSafeInteger(id) || typeof method !== "string") throw Error();
      // Decline both capability probes locally. Anvil then uses individual state reads.
      if ((method === "anvil_nodeInfo" && params === null) ||
          (method === "eth_getAccountInfo" && Array.isArray(params) && params.length === 2)) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ jsonrpc, id, error: { code: -32601, message: "Method not found" } }));
        return;
      }
      if (!Array.isArray(params)) throw Error();
      let result;
      try {
        result = lookup(method, params);
      } catch (error) {
        reportMiss(net, method, params);
        throw error;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc, id, result }));
    } catch {
      failed = true;
      deny();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string" || bound.address !== "127.0.0.1") {
    server.close();
    throw Error("Invalid local socket");
  }
  const url = localEndpoint("http://" + bound.address + ":" + bound.port, bound.port);
  return { url, check, close() { server.close(); server.closeAllConnections(); } };
}
