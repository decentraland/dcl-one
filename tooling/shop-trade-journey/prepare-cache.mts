import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cacheFolder, checked, digest, header, matchBlock, validate, type Read } from "./lib/stack-cache.mts";

async function prepare() {
  const [, , net, path] = process.argv;
  if ((net !== "amoy" && net !== "sepolia") || !path || process.argv.length !== 4 || process.execArgv.length ||
      Object.keys(process.env).some(k => k !== "__CF_USER_TEXT_ENCODING") || process.stdin.isTTY) throw Error();
  const folder = cacheFolder(path);
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk;
    if (input.length > 4_000_000) throw Error();
  }
  const [line, ...rest] = input.split("\n");
  const url = new URL(line!);
  if (url.username || url.password || url.hash || (line !== url.href && line + "/" !== url.href) ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) throw Error();
  const reads: Read[] = JSON.parse(rest.join("\n") || "[]");
  if (!Array.isArray(reads)) throw Error();
  const requests = [{ method: "eth_chainId", params: [] }, header(net), ...reads];
  const seen = new Set<string>();
  for (const r of requests) {
    validate(net, r);
    const key = JSON.stringify([r.method, r.params]);
    if (seen.has(key)) throw Error();
    seen.add(key);
  }

  const rows: [Read, unknown][] = [];
  for (const r of requests) {
    const id = rows.length + 1;
    const response = await fetch(url, {
      method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: r.method, params: r.params }),
    });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw Error();
    }
    const reply = await response.json() as { jsonrpc: string; id: number; result: unknown };
    if (reply.jsonrpc !== "2.0" || reply.id !== id || !("result" in reply) || "error" in reply) throw Error();
    checked(net, r, reply.result);
    if (r.method === "eth_getBlockByNumber" && r.params[1]) matchBlock(rows[1]![1], reply.result);
    rows.push([r, reply.result]);
  }
  const data = JSON.stringify({ rows, checksum: digest(JSON.stringify(rows)) });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  cacheFolder(folder);
  const temp = join(folder, randomUUID());
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
  renameSync(temp, join(folder, net + ".json"));
}

// An endpoint can contain credentials. Never forward a transport or parse error.
prepare().catch(() => {
  console.error("Cache preparation refused or incomplete");
  process.exitCode = 1;
});
