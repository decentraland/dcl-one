import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkSockets, checkWall } from "./linux-wall.mts";

const real = readFileSync(join(import.meta.dirname, "../linux/wall.test.mts"), "utf8").match(/^test\(/gm)!.length;
test("the real Linux wall", { skip: real + " Linux wall tests not run: use test:linux" }, () => {});

test("the check refuses another Linux machine, and a run without the wall", async t => {
  const github = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" };
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  for (const missing of Object.keys(github)) {
    process.env = { ...before, ...github, [missing]: "" };
    await assert.rejects(checkWall(), /only on GitHub's temporary machines/);
  }
  process.env = { ...before, ...github };
  await assert.rejects(checkWall(), process.platform === "linux" ? /network besides loopback/ : /ENOENT/);
});

test("a visible socket, a relative path or an empty list stops the run", () => {
  const list = (...paths: string[]) => ["Num       RefCount Protocol Flags    Type St Inode Path",
    ...paths.map(path => "0000000000000000: 00000002 00000000 00010000 0001 01  1234" + (path && " " + path))].join("\n") + "\n";
  checkSockets(list("/none/a b", "", "@/abstract"));
  assert.throws(() => checkSockets(list("/none/a", import.meta.filename)), error => (error as Error).message.endsWith("visible in /" + import.meta.filename.split("/")[1]));
  assert.throws(() => checkSockets(list("/none/a", "some/socket")), /relative path/);
  assert.throws(() => checkSockets(list("/none/a") + "cut line\n"), /relative path/);
  for (const empty of ["", list(), list("", "@abstract")]) assert.throws(() => checkSockets(empty), /is empty/);
});
