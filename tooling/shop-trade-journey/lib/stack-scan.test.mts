import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("the public scan sees untracked files and changes hidden by later edits without printing their contents", t => {
  const cwd = mkdtempSync(join(tmpdir(), "scan-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet");
  // Use Git's empty tree as the base without creating a commit.
  const base = git("write-tree");
  const script = resolve("scan-stack.mts");
  const scan = () => spawnSync(process.execPath, [script, base], { cwd, encoding: "utf8" });
  const path = join(cwd, "local.mts");
  writeFileSync(path, "export const lane = 1;\n");
  assert.equal(scan().status, 0);
  for (const value of ["0x" + "1".repeat(40), "0x" + "b".repeat(64), "https://" + "site" + ".invalid",
    "/" + "Users" + "/operator", "mnemonic" + "=hidden", "operator" + "@" + "mail" + ".invalid"]) {
    writeFileSync(path, value);
    const failure = scan();
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /local\.mts/);
    assert.ok(!(failure.stderr + failure.stdout).includes(value));
  }
  git("add", "local.mts");
  writeFileSync(path, "export {};");
  assert.equal(scan().status, 1);
  git("add", "local.mts");
  assert.equal(scan().status, 0);
  writeFileSync(join(cwd, "capture.png"), "private");
  assert.equal(scan().status, 1);
});
