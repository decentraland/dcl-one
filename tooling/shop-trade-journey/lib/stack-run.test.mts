import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, renameSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { concat, keccak256, toHex } from "viem";
import { buildEnvironment, cleanRevision, fingerprint, verifyBuilds } from "../build-local.mts";
import { anchors, checked, hex } from "./stack-cache.mts";
import { loginOnly } from "./stack-browser.mts";
import { CallReverted } from "./stack-forks.mts";
import { sellsItem, tradeCases, type TradeId } from "./stack-plan.mts";
import { endpoint, flagsFixture, flagsSource, requireFlags } from "./stack-gateway.mts";
import { contained, Lifetime, profile } from "./stack-life.mts";
import { SEPOLIA_MANA } from "./contracts.mts";
import { fixtureReads, beaconRoots, word } from "./stack-store.mts";

test("the launcher refuses missing or altered local flags before starting Sites", () => {
  for (const store of [false, true]) {
    const source = flagsSource(store);
    for (const value of [undefined, "", source.slice(0, -1), source.replace("true", "false"), source + "x", flagsSource(!store)])
      assert.throws(() => requireFlags({ FEATURE_FLAGS_URL: value }, store));
    requireFlags({ FEATURE_FLAGS_URL: source }, store);
  }
});

test("only a case with a creator opens My Store, and every other one keeps its switches", () => {
  const before = { flags: { "dapps-shop-marketplace-features": true }, variants: {} };
  assert.deepEqual(flagsFixture(), before);
  for (const id of Object.keys(tradeCases) as TradeId[])
    assert.deepEqual(flagsFixture(sellsItem(id)), id === "UC-22a" ? { ...before, flags: { ...before.flags, "dapps-shop-my-store": true } } : before);
});

for (const store of [false, true]) test("Sites reads the gateway flags in its network sandbox" + (store ? ", with My Store" : ""), { skip: process.platform !== "darwin" }, () => {
  // Resolve the Sites aliases for this source-only test. Use the actual loader and native fetch.
  const source = `
    import { registerHooks } from "node:module";
    import { channel } from "node:diagnostics_channel";
    import { pathToFileURL } from "node:url";
    channel("net.client.socket").subscribe(() => process.exit(1));
    registerHooks({ resolve(name, context, next) {
      if (name === "@shop/discovery/lib/rolloutFlags") return next(pathToFileURL("library/shop/discovery/lib/rolloutFlags.ts").href);
      if (["./ttl-memo", "./request-deadline"].includes(name)) return next(name + ".ts");
      return next(name);
    } });
    const { flagsAnswer, isUnread } = await import("./apps/sites/src/data/lib/feature-flags.server.ts");
    for (const app of ["dapps", "builder"]) {
      const flags = await flagsAnswer(app);
      if (isUnread(flags)) process.exit(2);
      console.log(JSON.stringify(flags));
    }`;
  const out = execFileSync("/usr/bin/sandbox-exec", ["-p", profile(), process.execPath, "--input-type=module", "-e", source],
    { cwd: new URL("../../../", import.meta.url), env: { FEATURE_FLAGS_URL: flagsSource(store) }, timeout: 5000 });
  assert.deepEqual(out.toString().trim().split("\n").map(row => JSON.parse(row)), [flagsFixture(store), flagsFixture(store)]);
});

test("the local build ignores inherited Vite settings and refuses ignored environment files", t => {
  const dir = mkdtempSync(join(tmpdir(), "build-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, ".env.production"), "");
  execFileSync("git", ["add", "-f", ".env.production"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), ".env*\n");
  const env = { PATH: "bin", VITE_SHOP_CHAIN_ID: "137", VITE_OTHER: "unexpected" };
  assert.deepEqual(buildEnvironment(dir, "test", env), { PATH: "bin", SHOP_LOCAL_REVISION: "test",
    VITE_SHOP_CHAIN_ID: "80002", VITE_SHOP_ETHEREUM_CHAIN_ID: "11155111", VITE_CREATORS_ENV: "dev",
    VITE_SHOP_CREDITS_MANAGER: "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c" });
  for (const name of [".env", ".env.production" + ".local", ".env.other"]) {
    writeFileSync(join(dir, name), "");
    assert.throws(() => buildEnvironment(dir, "test", env), /untracked/);
    rmSync(join(dir, name));
  }
});

test("successful shutdown waits for the children before removing only its own folder", async t => {
  const life = new Lifetime();
  const other = mkdtempSync(join(tmpdir(), "shop-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  let root = "";
  await life.run(async () => {
    root = life.createRoot();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    life.watch(child, "fork");
    await once(child, "spawn");
    life.own(async () => {
      await once(child, "close");
      assert.ok(existsSync(root));
    });
  });
  assert.equal(existsSync(root), false);
  assert.ok(existsSync(other));
});

for (const mode of ["startup", "replacement", "shutdown"]) test("keeps the run path after " + mode + " failure", async t => {
  const log = t.mock.method(console, "error", () => {});
  const life = new Lifetime();
  const dir = life.createRoot();
  t.after(() => { for (const path of [dir, dir + "-old"]) rmSync(path, { recursive: true, force: true }); });
  await assert.rejects(life.run(async () => {
    if (mode === "startup") throw Error("failed");
    if (mode === "shutdown") life.own(() => { throw Error("failed"); });
    if (mode === "replacement") {
      renameSync(dir, dir + "-old");
      mkdirSync(dir);
    }
  }));
  assert.ok(existsSync(dir));
  assert.deepEqual(log.mock.calls[0].arguments, ["Run directory kept at", dir]);
});

test("a local edit stops the checkout check, including an untracked or staged file", t => {
  const dir = mkdtempSync(join(tmpdir(), "checkout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "source"), "changed");
  assert.throws(() => cleanRevision(dir), /clean worktree/);
  execFileSync("git", ["add", "source"], { cwd: dir });
  assert.throws(() => cleanRevision(dir), /clean worktree/);
});

test("both builds must still match the clean commit, including the Sites chunks", t => {
  const dir = mkdtempSync(join(tmpdir(), "builds-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ["apps/sites/build/server/index.js", "apps/sites/build/client/chunk.js",
    "services/catalyst/target/debug/examples/shop_local"].map(name => join(dir, name));
  for (const file of files) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "first");
  }
  assert.throws(() => verifyBuilds("one", dir));
  writeFileSync(files[2] + ".build", fingerprint(dir, "one"));
  verifyBuilds("one", dir);
  assert.throws(() => verifyBuilds("two", dir));
  for (const file of files) {
    writeFileSync(file, "other");
    assert.throws(() => verifyBuilds("one", dir));
    writeFileSync(file, "first");
  }
});

test("historical time anchors never admit another block, transactions or account state", () => {
  for (const net of ["amoy", "sepolia"] as const) {
    for (const [number, hash] of Object.entries(anchors[net])) {
      const header = { method: "eth_getBlockByNumber", params: [number, false] };
      checked(net, header, { number, hash });
      assert.throws(() => checked(net, header, { number, hash: word(0) }));
      assert.throws(() => checked(net, header, { number: hex(Number(number) + 1), hash }));
      assert.throws(() => checked(net, { ...header, params: [number, true] }, { number, hash }));
      assert.throws(() => checked(net, { method: "eth_getCode", params: [toHex(1, { size: 20 }), number] }, "0x"));
    }
  }
});

test("the local wallet connects only for login and signs that login once", async () => {
  const address = toHex(1, { size: 20 });
  const other = toHex(2, { size: 20 });
  let calls = 0;
  const { ask, wallet } = loginOnly({ address, signMessage: async () => { calls++; return "0x"; } });
  const expiry = new Date(Date.now() + 30 * 86400000).toISOString();
  const login = toHex("Decentraland Login\nEphemeral address: " + other + "\nExpiration: " + expiry);
  await assert.rejects(ask(true, "eth_requestAccounts", []));
  wallet.signsIn = true;
  await ask(true, "eth_requestAccounts", []);
  for (const method of ["eth_sign", "eth_signTypedData_v4", "eth_sendRawTransaction", "eth_sendTransaction"])
    await assert.rejects(ask(true, method, [login, address]));
  await assert.rejects(ask(false, "personal_sign", [login, address]));
  await assert.rejects(ask(true, "personal_sign", [login, other]));
  await assert.rejects(ask(true, "personal_sign", [login + "00", address]));
  assert.equal(await ask(true, "personal_sign", [login, address]), "0x");
  await assert.rejects(ask(true, "personal_sign", [login, address]));
  assert.equal(calls, 1);
});

test("the wire endpoint withholds node details, setup and sends on both networks", async () => {
  const life = new Lifetime();
  let calls = 0;
  const read = async (method: string) => {
    if (method === "eth_call" || method === "eth_estimateGas") throw new CallReverted();
    return ++calls;
  };
  await life.run(async () => {
    const port = await endpoint(life, { amoy: read, sepolia: read });
    for (const path of ["/amoy", "/sepolia"]) {
      const rpc = (method: string) => fetch("http://127.0.0.1:" + port + path, { method: "POST",
        body: JSON.stringify({ method, jsonrpc: "2.0", params: [], id: 1 }) });
      for (const m of ["anvil_nodeInfo", "anvil_impersonateAccount", "anvil_setBalance", "evm_setNextBlockTimestamp", "evm_mine", "eth_sendRawTransaction", "eth_sendTransaction"])
        assert.equal((await rpc(m)).status, 403);
      assert.equal((await rpc("eth_chainId")).status, 200);
      for (const method of ["eth_call", "eth_estimateGas"]) {
        const response = await rpc(method);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { id: 1, jsonrpc: "2.0", error: { code: 3, message: "execution reverted" } });
      }
    }
    assert.equal(calls, 2);
  });
});

test("the header reads only the fresh account's empty balance from the Sepolia MANA fixture", () => {
  const who = toHex(7, { size: 20 });
  const pinned = () => { throw Error("missing"); };
  const lookup = fixtureReads("sepolia", [who], pinned);
  const slot = (owner: number, index: number) => keccak256(concat([word(owner), word(index)]));
  const read = (key: string) => lookup("eth_getStorageAt", [SEPOLIA_MANA, key, "latest"]);
  assert.equal(read(slot(7, 1)), word(0));
  assert.throws(() => read(slot(8, 1)), /missing/);
  assert.throws(() => read(slot(7, 2)), /missing/);
  assert.throws(() => lookup("eth_getStorageAt", [SEPOLIA_MANA, slot(7, 1), "pending"]), /missing/);
  assert.throws(() => fixtureReads("amoy", [who], pinned)("eth_getStorageAt", [SEPOLIA_MANA, slot(7, 1), "latest"]), /missing/);
});

test("only the local timestamp and root slots wrap around the beacon ring", () => {
  const lookup = fixtureReads("sepolia", [], () => { throw Error("missing"); }, 8190);
  const slot = (n: number) => lookup("eth_getStorageAt", [beaconRoots, toHex(n), "latest"]);
  for (const base of [0, 8191]) {
    assert.equal(slot(base), word(0));
    assert.equal(slot(base + 11), word(0));
    assert.throws(() => slot(base + 12));
    assert.throws(() => slot(base + 8190));
  }
});

test("children cannot ask the system resolver to look up names", { skip: process.platform !== "darwin" }, () => {
  const script = `
    const socket = require("node:net").connect("/private/var/run/mDNSResponder");
    socket.on("connect", () => { socket.destroy(); process.exitCode = 1; });
    socket.on("error", error => {
      if (error.code !== "EPERM") throw error;
      require("node:dns").lookup("shop-probe.test.", err => console.log(err ? "blocked" : "resolved"));
    });`;
  for (const policy of [profile(), profile(4312)]) {
    const out = execFileSync("/usr/bin/sandbox-exec", ["-p", policy, process.execPath, "-e", script], { timeout: 5000 });
    assert.equal(out.toString().trim(), "blocked");
  }
});

test("a server or browser process can only reach the assigned listener", { skip: process.platform !== "darwin" }, async t => {
  const ports: number[] = [];
  for (let i = 0; i < 3; i++) {
    const s = createServer(c => c.end()).listen(0, "127.0.0.1");
    t.after(() => { s.close(); });
    await once(s, "listening");
    ports.push((s.address() as { port: number }).port);
  }
  const dir = mkdtempSync(join(tmpdir(), "socket-"));
  const path = join(dir, "node.ipc");
  const ipc = createServer(c => c.end()).listen(path);
  await once(ipc, "listening");
  t.after(() => { ipc.close(); rmdirSync(dir); });
  for (const allowed of ports.slice(0, 2)) {
    const code = 'for(const p of ' + JSON.stringify(ports) + ') require("node:net").connect(p,"127.0.0.1")' +
      '.on("connect",function(){console.log(p);this.destroy()}).on("error",e=>console.log(e.code))';
    const result = execFileSync("/usr/bin/sandbox-exec", ["-p", profile(allowed), process.execPath, "-e", code], { timeout: 5000 });
    assert.deepEqual(result.toString().trim().split("\n").sort(), [String(allowed), "EPERM", "EPERM"].sort());
    assert.ok(!profile(allowed).includes(String(ports[2])));
  }
  for (const policy of [profile(), profile(ports[0]), profile(ports[1], [ports[0], ports[2]])]) {
    const code = 'for(const method of ["evm_mine","evm_setNextBlockTimestamp"]) require("node:net").connect(' +
      JSON.stringify(path) + ',function(){this.end(JSON.stringify({method}))}).on("error",e=>console.log(e.code))';
    assert.equal(execFileSync("/usr/bin/sandbox-exec", ["-p", policy, process.execPath, "-e", code],
      { timeout: 5000 }).toString().trim(), "EPERM\nEPERM");
  }
});

test("the launcher names an unsafe cache directory without printing private details", () => {
  const script = `
    import { Lifetime } from "./lib/stack-life.mts";
    Lifetime.prototype.run = async () => { throw Error(process.argv[1]); };
    await import("./local.mts");
  `;
  for (const detail of ["", " private detail"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, "Unsafe cache directory" + detail], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(detail ? "check failed" : "Unsafe cache directory"));
    assert.doesNotMatch(result.stderr, /private detail/);
  }
});

test("the launcher refuses Linux outside GitHub's machines, and starts nothing there without the wall", () => {
  const script = 'Object.defineProperty(process, "platform", { value: "linux" }); await import("./local.mts");';
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, "local.mts",
    "UC-01h", "revision", "cache", "exclusions"], { encoding: "utf8", env: { ...process.env, RUNNER_ENVIRONMENT: "" } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /only on GitHub's temporary machines\n.*stopped at platform/);
  const child = 'Object.defineProperty(process, "platform", { value: "linux" }); (await import("./lib/stack-life.mts")).contained([], "anvil");';
  assert.match(spawnSync(process.execPath, ["--input-type=module", "-e", child], { encoding: "utf8" }).stderr, /requires macOS/);
});

test("each child on macOS keeps its own sandbox", { skip: process.platform !== "darwin" }, () => {
  assert.deepEqual(contained([4101, 4102, 4103], "anvil", "--port", "0"),
    ["/usr/bin/sandbox-exec", ["-p", profile(4101, [4102, 4103]), "anvil", "--port", "0"]]);
  assert.deepEqual(contained([], "initdb"), ["/usr/bin/sandbox-exec", ["-p", profile(), "initdb"]]);
});

for (const mode of ["SIGINT", "SIGTERM", "SIGHUP", "crash", "startup"]) test(mode + " leaves no children or listeners", async () => {
  const script = 'import {Lifetime} from ' + JSON.stringify(new URL("./stack-life.mts", import.meta.url)) + ';' +
    'import {spawn} from "node:child_process"; import {createServer} from "node:net";' +
    'const life=new Lifetime(); await life.run(async()=>{' +
    'const children = [1,2].map(()=>spawn(process.execPath,["-e","setInterval(()=>{},1000)"]));' +
    'const ports=[];for(const c of children){life.watch(c,"fork");const s=createServer();' +
    'await new Promise(r=>s.listen(0,"127.0.0.1",r));life.own(()=>s.close()); ports.push(s.address().port)}' +
    'console.log(JSON.stringify([children.map(c=>c.pid),ports]));' +
    (mode === "startup" ? 'throw Error();' : mode === "crash" ? 'children[0].kill();' : '') +
    'await new Promise(()=>{});}).catch(()=>process.exitCode=1)';
  const runner = spawn(process.execPath, ["--input-type=module", "-e", script]);
  const exit = once(runner, "exit");
  const [pids, ports] = JSON.parse(String((await once(runner.stdout, "data"))[0]));
  if (mode === "SIGINT" || mode === "SIGTERM" || mode === "SIGHUP") runner.kill(mode);
  assert.equal((await exit)[0], 1);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  for (const port of ports) {
    const s = createServer().listen(port, "127.0.0.1");
    await once(s, "listening");
    s.close();
  }
});

test("the launcher prints only fixed local refusals and keeps raw errors private", async () => {
  const { localFailure } = await import("./stack-life.mts");
  for (const reason of ["Unexpected local request", "Local trade request refused", "Write to the local Ethereum fork", "Write to the local Amoy fork",
    "Write during a search", "Wallet request during a search", "Write while reading the bells", "Wallet request while reading the bells"]) {
    assert.equal(localFailure(Error(reason)), reason);
    assert.equal(localFailure(Error(reason + " with details")), "check failed");
    assert.equal(localFailure(reason), "check failed");
  }
  for (const reason of ["Unexpected external response", "Unexpected service worker", "Unexpected socket", "Unexpected local read", "unrecognized failure"])
    assert.equal(localFailure(Error(reason)), "check failed");
});
