// The real wall, on a GitHub machine. Nothing is skipped: a missing bwrap fails.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const lib = join(import.meta.dirname, "../lib");
function build(t: TestContext, ...program: string[]) {
  const run = mkdtempSync(join(homedir(), "wall-"));
  t.after(() => rmSync(run, { recursive: true }));
  return { run, args: [join(lib, "linux-wall.sh"), run, ...program] };
}

test("every check passes inside, and only the run folder can be written", t => {
  const code = `const { checkWall } = await import(${JSON.stringify(join(lib, "linux-wall.mts"))});
    const { writeFileSync } = await import("node:fs");
    const began = Date.now();
    await checkWall();
    console.log("Wall checks: " + (Date.now() - began) + " ms");
    const { contained } = await import(${JSON.stringify(join(lib, "stack-life.mts"))});
    const child = JSON.stringify(contained([4101], "anvil", "--port", "0"));
    if (child !== '["anvil",["--port","0"]]') throw Error("A child would start as " + child);
    if ((await import("node:os")).tmpdir() !== "/tmp") throw Error("The inherited TMPDIR is still set");
    writeFileSync("/tmp/written", "");
    const reason = await checkWall().then(() => "", error => error.message);
    if (!reason.endsWith("folder isn't empty")) throw Error("A used run folder was accepted");
    try { writeFileSync(${JSON.stringify(join(lib, "written"))}, ""); } catch (error) { if (error.code === "EROFS") process.exit(7); }`;
  const { run, args } = build(t, process.execPath, "--input-type=module", "-e", code);
  const began = Date.now();
  const result = spawnSync("/bin/sh", args, { encoding: "utf8", timeout: 60_000, env: { ...process.env, TMPDIR: homedir() } });
  t.diagnostic("Whole start: " + (Date.now() - began) + " ms. " + result.stdout.trim());
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(readdirSync(run), ["written"]);
});

test("a service's socket that can be seen inside stops the run", async t => {
  const { run, args } = build(t, process.execPath, "--input-type=module", "-e",
    `await (await import(${JSON.stringify(join(lib, "linux-wall.mts"))})).checkWall();`);
  const folder = mkdtempSync(join(homedir(), "service-"));
  const service = createServer().listen(join(folder, "socket"));
  t.after(() => { service.close(); rmSync(folder, { recursive: true }); });
  await once(service, "listening");
  const result = spawnSync("/bin/sh", args, { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes("a socket is visible in /" + folder.split("/")[1] + "\n"), result.stderr);
  assert.deepEqual(readdirSync(run), []);
});

test("nothing is left when the program, bwrap or its parent ends", async t => {
  for (const [who, signal] of [["program", "exits"], ["bwrap", "SIGINT"], ["bwrap", "SIGTERM"], ["bwrap", "SIGHUP"], ["bwrap", "SIGKILL"], ["parent", "SIGKILL"]]) {
    const { run, args } = build(t, "/bin/sh", "-c", '/bin/sh -c "sleep 600; :" "$1" & echo ready; read line', "sh", "marker");
    const marker = run.slice(-11);
    args[args.length - 1] = marker;
    const running = () => readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => {
      try { return readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0").includes(marker); } catch { return false; }
    });
    const outer = spawn("/bin/sh", who === "parent" ? ["-c", '/bin/sh "$@" <&3 & wait', "sh", ...args] : args,
      { stdio: ["pipe", "pipe", "inherit", "pipe"] });
    const ended = once(outer, "exit");
    await Promise.race([once(outer.stdout!, "data"), ended.then(() => { throw Error("The wall ended before it was ready"); })]);
    assert.ok(running().length >= 3, who);
    if (who === "program") outer.stdin!.end();
    else outer.kill(signal as NodeJS.Signals);
    await ended;
    for (const end = Date.now() + 5000; running().length && Date.now() < end;) await sleep(20);
    assert.deepEqual(running(), [], who + " " + signal);
  }
});
