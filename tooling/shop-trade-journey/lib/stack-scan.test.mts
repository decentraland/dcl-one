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

for (const variant of ["always-on colour", "removed in a later commit", "BigInt", "leading ++ "]) {
  test("the public scan refuses a fake key with " + variant, t => {
    const cwd = mkdtempSync(join(tmpdir(), "history-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test",
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("commit", "--allow-empty", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    const scan = () => spawnSync(process.execPath, [resolve("scan-stack.mts"), base], { cwd, encoding: "utf8" });
    if (variant === "always-on colour") git("config", "color.ui", "always");
    const fake = "0x" + "ab".repeat(32);
    const path = join(cwd, "example.mts");
    writeFileSync(path, (variant === "leading ++ " ? "++ " : "") + fake + (variant === "BigInt" ? "n" : "") + "\n");
    git("add", "example.mts");
    if (variant === "removed in a later commit") {
      git("commit", "-qm", "add");
      writeFileSync(path, "export {};\n");
      git("commit", "-qam", "replace");
    }
    const result = scan();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /example\.mts/);
    assert.ok(!(result.stdout + result.stderr).includes(fake));
  });
}
