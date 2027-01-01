import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cleanRevision, verifyBuilds } from "./build-local.mts";
import { startStore } from "./lib/stack-forks.mts";
import { Lifetime, profile } from "./lib/stack-life.mts";
import { endpoint, gateway } from "./lib/stack-gateway.mts";
import { emailSession, localClient, localLabel, serverLock } from "./lib/stack-email.mts";
import { visit } from "./lib/stack-browser.mts";

export type LocalSession = ReturnType<typeof emailSession>;

process.umask(0o077);
const life = new Lifetime();
let stage = "arguments";
try {
  await life.run(async () => {
    const [id, revision, cache, exclusions] = process.argv.slice(2);
    const client = id === "UC-01i" ? localClient() : undefined;
    const buying = id === "UC-01a" || !!client;
    if (client) console.log(localLabel, "with a local buyer and 1 local MANA. The staged 5 MANA check is separate.");
    const trade = id === "--prove-11b" ? "UC-11b" : id === "--prove-18a" ? "UC-18a" : undefined;
    const proof = id === "--prove-relay" || buying || !!trade;
    if ((!proof && id !== "UC-01h") || !exclusions || process.argv.length !== 6) throw Error();
    stage = "platform";
    profile();
    stage = "checkout (require a clean worktree at the requested commit)";
    if (revision !== cleanRevision()) throw Error();
    stage = "build verification (run build-local.mts)";
    verifyBuilds(revision);
    console.log("Verified Sites and Shop at", revision);
    stage = "fork setup";
    const store = await startStore({ revision, cache, exclusions }, life, proof, buying, !!client, trade);
    const reserved = trade ? createServer().listen(0, "127.0.0.1") : undefined;
    let gatewayPort = 0;
    if (reserved) {
      life.own(() => { if (reserved.listening) reserved.close(); });
      await once(reserved, "listening");
      const address = reserved.address();
      if (!address || typeof address === "string") throw Error();
      gatewayPort = address.port;
    }
    const reads = await endpoint(life, store);
    const cwd = fileURLToPath(new URL("../../", import.meta.url));
    const env = { HOME: store.root, PATH: process.env.PATH, LC_ALL: "C", POLYGON_CHAIN_ID: "80002", ETHEREUM_CHAIN_ID: "11155111" };
    async function start(name: string, args: string[], ready: RegExp, port?: number, dir = store.root) {
      stage = name;
      const gate = name === "Shop" ? store.gate : undefined;
      const extra: number[] = [];
      if (gate) {
        // The example binds this port before enabling its internal RPC router.
        const probe = createServer().listen(0, "127.0.0.1");
        await once(probe, "listening");
        const bound = probe.address();
        probe.close();
        if (!bound || typeof bound === "string") throw Error();
        extra.push(gate.port, bound.port);
      }
      const child = spawn("/usr/bin/sandbox-exec", ["-p", profile(port, extra), ...args], {
        cwd: dir, env: { ...env, SHOP_LOCAL_REVISION: revision, PORT: "0", HOST: "127.0.0.1", READ_PORT: String(port ?? ""),
          ...(client && name === "Sites" && { THIRDWEB_CLIENT_ID: client }),
          ...(client && gate && { LOCAL_PICTURE: "1" }),
          ...(gate && { WRITE_PORT: String(extra[0]), SPLIT_PORT: String(extra[1]), ...((buying || trade) && { PURCHASE: "1" }),
            ...(trade && { TRADES: "1", GATEWAY_PORT: String(gatewayPort) }) }) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      life.watch(child, name);
      child.stdin.on("error", () => life.abort(Error(name + " stopped")));
      if (gate) store.supply(child.stdin);
      else child.stdin.end();
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("startup timed out after 90 seconds")), 90_000).unref();
        for (const input of [child.stdout, child.stderr])
          createInterface({ input }).on("line", line => {
            const match = ready.exec(line);
            if (match) { clearTimeout(timer); resolve(Number(match[1])); }
          });
      });
    }
    stage = "database setup";
    const db = (cmd: string, ...args: string[]) => execFileSync("/usr/bin/sandbox-exec",
      ["-p", profile(), cmd, ...args], { cwd: store.root, env, stdio: "ignore", timeout: 30_000 });
    db("initdb", "-D", "pg", "-U", "forktest", "--auth-local=trust", "--auth-host=reject", "--encoding=UTF8");
    await start("database", ["postgres", "-D", "pg", "-k", store.root, "-c", "listen_addresses="],
      /database system is ready to accept connections/);
    db("psql", "-X", "-U", "forktest", "-h", store.root, "-d", "postgres", "-v", "ON_ERROR_STOP=1",
      "-c", 'CREATE COLLATION IF NOT EXISTS pg_catalog."en_US.utf8" (provider=libc, locale=\'en_US.UTF-8\')');
    const api = await start("Shop", [cwd + "services/catalyst/target/debug/examples/shop_local"], /^shop (\d+)$/, reads);
    if (store.gate && !buying) {
      stage = "guarded relay";
      if (reserved) await new Promise<void>(resolve => reserved.close(() => resolve()));
      const port = await gateway(life, store.root, reads, api, undefined, revision, store.gate, undefined, gatewayPort);
      const costs = await store.gate.run(port, api);
      console.log(trade ? "Mined local acceptance" : "Mined approval and purchase", "(gas used, limit, price and maximum in wei)", costs);
      return;
    }
    const web = await start("Sites", [process.execPath, "scripts/serve/main.mts", "build/server/index.js"],
      /^\[sites\] http:\/\/127\.0\.0\.1:(\d+)$/, undefined, cwd + "apps/sites");
    stage = "gateway";
    if (client) await serverLock(web);
    const local = client ? { store, signedIn: false, pictures: 0, refused: 0 } : undefined;
    const port = await gateway(life, store.root, reads, api, web, revision, store.gate, local);
    stage = id;
    const login = client && local ? emailSession(local, port, client) : undefined;
    try {
      await visit(life, store, port, step => { stage = id + " step " + step; }, login);
    } finally {
      if (local) console.log("mainnet balance refused ×" + local.refused, "local thumbnail stand-in ×" + local.pictures);
    }
    await store.verify();
  });
  console.log(process.argv[2] === "--prove-relay" ? "Relay proof passed" : process.argv[2] + (process.argv[2] === "UC-01i" ? " passed (" + localLabel + ")" : " passed"));
} catch (error) {
  // Never print page text, wallet details or a raw exception.
  const reason = error instanceof Error && [
    "Local Shop response too large", "Local Shop request timed out",
    "sepolia pinned state unavailable", "amoy pinned state unavailable", "Wallet refused a request",
    "This launcher requires macOS process isolation", "Browser stopped", "Unexpected external response", "Unexpected service worker", "Fork unavailable",
    "amoy stopped", "sepolia stopped", "startup timed out after 90 seconds", "Stack shutdown failed", "Run directory replaced",
    "Incomplete login", "Interrupted", "Shop stopped", "Sites stopped", "database stopped",
  ].includes(error.message) ? error.message : error instanceof Error && error.name === "TimeoutError"
    ? "timed out waiting for the page" : "check failed";
  console.error("Local stack stopped at " + stage + " (" + reason + ")");
  process.exitCode = 1;
}
