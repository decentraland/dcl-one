import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cleanRevision, verifyBuilds } from "./build-local.mts";
import { startStore } from "./lib/stack-forks.mts";
import { checkWall } from "./lib/linux-wall.mts";
import { contained, Lifetime, localFailure, profile } from "./lib/stack-life.mts";
import { endpoint, gateway, flagsSource, requireFlags } from "./lib/stack-gateway.mts";
import { emailSession, localClient, localLabel, serverLock } from "./lib/stack-email.mts";
import { isTrade, saleFor, sellsItem, tradeCases } from "./lib/stack-plan.mts";
import { storedNotices } from "./lib/stack-bells.mts";
import { visit } from "./lib/stack-browser.mts";
import { AMOY_CREDITS_MANAGER } from "./lib/contracts.mts";
import { creditStops } from "./lib/stack-credits.mts";
import { pins } from "./lib/stack-cache.mts";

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
    const journey = isTrade(id) ? id : undefined;
    const named = id?.replace("--prove-", "UC-");
    const trade = journey ?? (isTrade(named) ? named : saleFor(id));
    // A case where A creates an item sells it from My Store, which reads the Builder.
    const creates = !!trade && sellsItem(trade);
    const bells = !!saleFor(id);
    const proof = id === "--prove-relay" || buying || !!trade;
    const looking = id === "UC-35a";
    if ((!proof && !looking && id !== "UC-01h") || !exclusions || process.argv.length !== 6) throw Error();
    stage = "platform";
    if (process.platform === "linux") await checkWall().catch(error => { console.error(error.message); throw error; });
    else profile();
    stage = "checkout (require a clean worktree at the requested commit)";
    if (revision !== cleanRevision()) throw Error();
    stage = "build verification (run build-local.mts)";
    verifyBuilds(revision);
    console.log("Verified Sites and Shop at", revision);
    stage = "fork setup";
    const store = await startStore({ revision, cache, exclusions }, life, proof, buying, !!client, trade, !!journey, looking, bells);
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
      const childEnv = { ...env, SHOP_LOCAL_REVISION: revision, PORT: "0", HOST: "127.0.0.1", READ_PORT: String(port ?? ""),
          ...(name === "Sites" && { FEATURE_FLAGS_URL: flagsSource(creates) }),
          ...(client && name === "Sites" && { THIRDWEB_CLIENT_ID: client }),
          ...(name === "Shop" && (id === "UC-01h" || looking || buying || journey) && { LOCAL_PICTURE: "1" }),
          ...(gate && { WRITE_PORT: String(extra[0]), SPLIT_PORT: String(extra[1]), ...((buying || trade) && { PURCHASE: "1" }),
            ...(trade && { TRADES: String(tradeCases[trade].trades), PUBLICATIONS: String(tradeCases[trade].publications), GATEWAY_PORT: String(gatewayPort), ...(creates && { BUILDER: "1" }),
              // The index of Credits starts after the saved block, so it asks for no public history.
              ...(tradeCases[trade].end === "credited" && { CREDITS_MANAGER: AMOY_CREDITS_MANAGER, CREDITS_FROM: String(pins.amoy.block + 1) }) }) }) };
      if (name === "Sites") requireFlags(childEnv, creates);
      const child = spawn(...contained(port === undefined ? [] : [port, ...extra], args[0], ...args.slice(1)), {
        cwd: dir, env: childEnv, stdio: ["pipe", "pipe", "pipe"],
      });
      life.watch(child, name);
      child.stdin.on("error", () => life.abort(Error(name + " stopped")));
      if (gate) store.supply(child.stdin);
      else child.stdin.end();
      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("startup timed out after 90 seconds")), 90_000).unref();
        for (const input of [child.stdout, child.stderr])
          createInterface({ input }).on("line", line => {
            if (name === "Shop" && creditStops.has(line)) console.error(line);
            const match = ready.exec(line);
            if (match) { clearTimeout(timer); resolve(Number(match[1])); }
          });
      });
    }
    stage = "database setup";
    const db = (cmd: string, ...args: string[]) => execFileSync(...contained([], cmd, ...args), { cwd: store.root, env, stdio: "ignore", timeout: 30_000 });
    db("initdb", "-D", "pg", "-U", "forktest", "--auth-local=trust", "--auth-host=reject", "--encoding=UTF8");
    await start("database", ["postgres", "-D", "pg", "-k", store.root, "-c", "listen_addresses="],
      /database system is ready to accept connections/);
    db("psql", "-X", "-U", "forktest", "-h", store.root, "-d", "postgres", "-v", "ON_ERROR_STOP=1",
      "-c", 'CREATE COLLATION IF NOT EXISTS pg_catalog."en_US.utf8" (provider=libc, locale=\'en_US.UTF-8\')');
    const api = await start("Shop", [cwd + "services/catalyst/target/debug/examples/shop_local"], /^shop (\d+)$/, reads);
    const local = { store, signedIn: false, pictures: 0, refused: 0 };
    const sites = () => start("Sites", [process.execPath, "scripts/serve/main.mts", "build/server/index.js"],
      /^\[sites\] http:\/\/127\.0\.0\.1:(\d+)$/, undefined, cwd + "apps/sites");
    if (store.gate && !buying && !journey) {
      stage = "guarded relay";
      let pages: number | undefined;
      if (reserved) await new Promise<void>(resolve => reserved.close(() => resolve()));
      const port = await gateway(life, store.root, reads, api, () => pages, revision, store.gate, bells ? local : undefined, gatewayPort);
      const costs = await store.gate.run(port, api);
      console.log(trade ? "Mined local call" : "Mined approval and purchase", "(gas used, limit, price and maximum in wei)", costs);
      if (!bells) return;
      // The sale is mined and published, and its guard takes nothing more. Only now is there a page to open.
      pages = await sites();
      stage = id;
      const stored = () => JSON.parse(execFileSync(...contained([], "psql", "-X", "-At", "-U", "forktest", "-h", store.root, "-d", "postgres",
        "-v", "ON_ERROR_STOP=1", "-c", storedNotices), { cwd: store.root, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }));
      await visit(life, store, port, step => { stage = id + " step " + step; }, undefined, undefined, false, stored);
      await store.verify();
      return;
    }
    const web = await sites();
    stage = "gateway";
    if (client) await serverLock(web);
    if (reserved) await new Promise<void>(resolve => reserved.close(() => resolve()));
    const port = await gateway(life, store.root, reads, api, web, revision, store.gate, local, gatewayPort);
    stage = id;
    const login = client ? emailSession(local, port, client) : undefined;
    try {
      await visit(life, store, port, step => { stage = id + " step " + step; }, login, journey && { id: journey, api, revision }, looking);
    } finally {
      if (client) console.log("mainnet balance refused ×" + local.refused);
      console.log("local thumbnail stand-in ×" + local.pictures);
    }
    await store.verify();
  });
  console.log(process.argv[2] === "--prove-relay" ? "Relay proof passed" : process.argv[2] + (process.argv[2] === "UC-01i" ? " passed (" + localLabel + ")" : " passed"));
} catch (error) {
  const reason = localFailure(error);
  console.error("Local stack stopped at " + stage + " (" + reason + ")");
  process.exitCode = 1;
}
