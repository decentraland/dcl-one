import { existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { refusedTolerance, toleranceProblem, toleranceReads, tradeEndpoint, tradeExtension, tradeReads } from "./lib/stack-trade-cache.mts";
import { creditSlotReads, creditSlotsProblem, creditsProblem, creditsReads, refusedCredits } from "./lib/stack-credits.mts";
import { refusedSettings, settingsEndpoint, settingsProblem, settingsReads } from "./lib/stack-settings.mts";
import { isDeepStrictEqual } from "node:util";
import { pins, openCache, cacheFolder, checked, digest, header, matchBlock, validate, type Read } from "./lib/stack-cache.mts";

// Only local labels and numeric status codes may reach stderr.
let failure = "Cache preparation refused or incomplete";
// A one-time read can't be asked again, so a failed check keeps what was answered, away from the cache that runs load.
let keep = () => {};

async function prepare() {
  const [, , net, path] = process.argv;
  const slots = process.argv[4] === "--trade-pages" ? "pages" : process.argv[4] === "--trade-slots";
  const trades = net === "amoy" && (slots || process.argv[4] === "--trades");
  // Each of these adds one fixed list to a saved cache, once.
  const once = net === "sepolia" && process.argv[4] === "--settings" ? { list: settingsReads(), problem: settingsProblem, refused: refusedSettings }
    : net === "amoy" && process.argv[4] === "--credits-code" ? { list: creditsReads(), problem: creditsProblem, refused: refusedCredits }
    : net === "amoy" && process.argv[4] === "--credits-slots" ? { list: creditSlotReads(), problem: creditSlotsProblem, refused: refusedCredits }
    : net === "amoy" && process.argv[4] === "--trade-tolerance" ? { list: toleranceReads(), problem: toleranceProblem, refused: refusedTolerance,
      prove: async (row: [Read, unknown]) => (await import("./lib/stack-forks.mts")).proveUnsaved(cacheFolder(path!), row) } : undefined;
  if ((net !== "amoy" && net !== "sepolia") || !path || process.argv.length !== (trades || once ? 5 : 4) || process.execArgv.length ||
      Object.keys(process.env).some(k => k !== "__CF_USER_TEXT_ENCODING" && !(k === "PATH" && once && "prove" in once)) || process.stdin.isTTY) throw Error();
  const stage = (step: string) => { if (trades || once) failure = "Cache preparation failed at " + step; };
  stage("cache directory");
  const folder = cacheFolder(path);
  stage("input");
  let input = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    input += chunk;
    if (input.length > 4_000_000) throw Error();
  }
  const [line, ...rest] = input.split("\n");
  stage("endpoint (refused)");
  if (net === "amoy" && (trades || once)) tradeEndpoint(line!);
  if (net === "sepolia" && once && line !== settingsEndpoint) throw Error();
  const url = new URL(line!);
  if (url.username || url.password || url.hash || (line !== url.href && line + "/" !== url.href) ||
      !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) throw Error();
  stage("read list");
  const reads: Read[] = JSON.parse(rest.join("\n") || "[]");
  if (!Array.isArray(reads) || (once && !isDeepStrictEqual(reads, once.list))) throw Error();
  const requests = [{ method: "eth_chainId", params: [] }, header(net), ...reads];
  // Resolve the public committee's owner from the same pin. No wallet address is stored in the plan.
  const registry = new URL("../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
  const committee = JSON.parse(readFileSync(registry, "utf8")).amoy.Committee.toLowerCase();
  const ownerSlot = (r: Read) => net === "amoy" && r.method === "eth_getStorageAt" &&
    r.params[0] === committee && r.params[1] === "0x0";
  const seen = new Set<string>();
  let requestedOwner = false;
  for (const r of requests) {
    if (r.params?.[0] === "@committee-owner") {
      if (!requestedOwner || r.params.length !== 2) throw Error();
      validate(net, { ...r, params: [committee, r.params[1]] });
    } else validate(net, r);
    if (ownerSlot(r)) requestedOwner = true;
    const key = JSON.stringify([r.method, r.params]);
    if (seen.has(key)) throw Error();
    seen.add(key);
  }

  let rows: [Read, unknown][] = [];
  const answers: [Read, unknown][] = [];
  let source: string | undefined, previous: [Read, unknown][] = [];
  if (once) {
    // These reads go after the rows that the cache has. None of those may be asked again or changed.
    stage("saved cache");
    source = readFileSync(join(folder, net + ".json"), "utf8");
    previous = JSON.parse(source).rows;
    openCache(folder, net);
    if (previous.some(([q]) => reads.some(r => isDeepStrictEqual(r, q)))) throw Error();
    stage("earlier refused answers");
    if (existsSync(join(folder, once.refused))) throw Error();
    keep = () => { if (answers.length) writeFileSync(join(folder, once.refused), JSON.stringify(answers), { mode: 0o600, flag: "wx" }); };
  }
  let owner: string | undefined;
  let nextId = 0;
  async function fetchRow(r: Read, step = "") {
    const id = ++nextId;
    const signal = AbortSignal.timeout(20_000);
    const reason = (why: string) => stage(step + " (" + why + ")");
    const failed = (error: unknown): never => {
      if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) reason("no answer in time");
      throw Error();
    };
    reason("no connection");
    const response = await fetch(url, {
      method: "POST", redirect: "error", credentials: "omit", signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: r.method, params: r.params }),
    }).catch(failed);
    reason("unexpected value");
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
      if (response.status !== 200 && Number.isInteger(response.status)) reason("HTTP " + response.status);
      await response.body?.cancel();
      throw Error();
    }
    const reply = await response.json().catch(failed) as { jsonrpc: string; id: number; result?: unknown; error?: { code?: number } };
    if (reply.jsonrpc !== "2.0" || reply.id !== id) throw Error();
    if ("error" in reply || !("result" in reply)) {
      const code = reply.error?.code;
      if (!("result" in reply) && Number.isSafeInteger(code)) reason("RPC error " + code);
      throw Error();
    }
    if (step === "header recheck" && reply.result && typeof reply.result === "object" &&
        "hash" in reply.result && typeof reply.result.hash === "string" && /^0x[0-9a-f]{64}$/i.test(reply.result.hash) &&
        reply.result.hash !== pins.amoy.hash)
      reason("header changed");
    return reply.result;
  }
  if (trades) {
    stage("purchase cache");
    const source = readFileSync(join(folder, "amoy.json"), "utf8");
    const previous: [Read, unknown][] = JSON.parse(source).rows;
    const lookup = openCache(folder, "amoy");
    if (slots) {
      stage("trade account cache");
      for (const q of tradeReads()) if (lookup(q) === "0x") throw Error();
      if (slots === "pages") for (const q of tradeReads(true)) lookup(q);
    }
    for (const [q] of previous) {
      if (reads.some(r => JSON.stringify([r.method, r.params]) === JSON.stringify([q.method, q.params]))) throw Error();
      rows.push([q, lookup(q)]);
    }
    stage("read list");
    rows.push(...await tradeExtension(reads, fetchRow, slots));
    stage("cache recheck (cache changed)");
    if (source !== readFileSync(join(folder, "amoy.json"), "utf8")) throw Error();
  } else for (const r of requests) {
    if (r.params[0] === "@committee-owner") {
      if (!owner) throw Error();
      r.params[0] = owner;
      validate(net, r);
      const key = JSON.stringify([r.method, r.params]);
      if (seen.has(key)) throw Error();
      seen.add(key);
    }
    const reply = { result: await fetchRow(r, `read ${rows.length + 1} of ${requests.length}, ${r.method}`) };
    if (once) answers.push([r, reply.result]);
    checked(net, r, reply.result);
    if (ownerSlot(r) && typeof reply.result === "string" && /^0x0{24}[a-f0-9]{40}$/i.test(reply.result))
      owner = "0x" + reply.result.slice(-40).toLowerCase();
    if (r.method === "eth_getBlockByNumber" && r.params[1]) matchBlock(rows[1]![1], reply.result);
    rows.push([r, reply.result]);
    if (once && rows.length === 2 && rows.some(row => !previous.some(old => isDeepStrictEqual(old, row)))) {
      stage("read 2, the chain and the block (not as saved)");
      throw Error();
    }
  }
  if (once) {
    const problem = once.problem(rows);
    stage("contracts (" + problem + ")");
    if (problem) throw Error();
    if ("prove" in once && once.prove) {
      // The fork takes the value from memory. Nothing is saved until the deployed code reads the same one.
      stage("the value on the fork");
      await once.prove(rows[2]!);
    }
    stage("cache recheck (cache changed)");
    if (source !== readFileSync(join(folder, net + ".json"), "utf8")) throw Error();
    rows = [...previous, ...rows.slice(2)];
  }
  stage("write");
  const data = JSON.stringify({ rows, checksum: digest(JSON.stringify(rows)) });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  cacheFolder(folder);
  const temp = join(folder, randomUUID());
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
  renameSync(temp, join(folder, net + ".json"));
}

// An endpoint can contain credentials. Never forward a transport or parse error.
prepare().catch(() => {
  console.error(failure);
  process.exitCode = 1;
  try { keep(); } catch { console.error("The refused answers could not be saved"); }
});
