import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function history(t: import("node:test").TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "history-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "base");
  return { cwd, git };
}

for (const variant of ["always-on colour", "removed in a later commit", "BigInt", "leading ++ "]) {
  test("the public scan refuses a fake key with " + variant, t => {
    const { cwd, git } = history(t);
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

for (const [label, value] of [
  ["a letter before the prefix", "done\\n0x" + "AB".repeat(32)],
  ["a word before a longer value", "key" + "f".repeat(81)],
  ["upper-case digits", "A".repeat(40)],
]) {
  test("the public scan refuses " + label, t => {
    const { cwd, git } = history(t);
    const base = git("write-tree");
    writeFileSync(join(cwd, "example.mts"), value!);
    const scan = spawnSync(process.execPath, [resolve("scan-stack.mts"), base], { cwd, encoding: "utf8" });
    assert.equal(scan.status, 1);
    assert.match(scan.stderr, /example\.mts/);
    assert.ok(!(scan.stdout + scan.stderr).includes(value!));
  });
}

test("the public scan checks subjects and bodies in the whole range except co-author lines", t => {
  const { cwd, git } = history(t);
  const fake = "A".repeat(64);
  const author = "Co-authored-by: Test <test" + "@" + "mail" + ".invalid>";
  const commit = (text: string) => git("commit", "--allow-empty", "-qm", text);
  const scan = (base: string) => spawnSync(process.execPath, [resolve("scan-stack.mts"), base], { cwd, encoding: "utf8" });
  commit(fake);
  const base = git("rev-parse", "HEAD");
  commit("plain\n\n" + author);
  assert.equal(scan(base).status, 0);
  for (const text of [fake, "subject\n\n" + fake + "\n" + author, "subject\n\n" + author.replace("Co-authored-by", "Contact"), "subject\n\n" + author.replace("Test", fake)]) {
    const last = git("rev-parse", "HEAD");
    commit(text);
    commit("plain");
    const result = scan(last);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /commit message/);
    assert.ok(!(result.stdout + result.stderr).includes(fake));
    assert.ok(!(result.stdout + result.stderr).includes("mail" + ".invalid"));
  }
});

test("the scan lets only exact public texts through, and only in their own file", t => {
  const { cwd, git } = history(t);
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD"), folder = join(cwd, "tooling/shop-trade-journey/lib");
  mkdirSync(folder, { recursive: true });
  const manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc" + "7c", fake = "0x" + "ab".repeat(20);
  const scan = (name: string, text: string) => {
    writeFileSync(join(folder, name), text + "\n");
    const { status } = spawnSync(process.execPath, [resolve("scan-stack.mts"), base], { cwd, encoding: "utf8" });
    rmSync(join(folder, name));
    return status;
  };
  const own = "stack-run.test.mts";
  assert.equal(scan(own, `const x = "${manager}";`), 0);
  // Another file, another value, one digit more or less, and a second value on the same line.
  assert.equal(scan("stack-other.test.mts", `const x = "${manager}";`), 1);
  for (const text of [`"${fake}"`, `"${manager}0"`, `"${manager.slice(0, -1)}d"`, manager, `"${manager}", "${fake}"`]) assert.equal(scan(own, text), 1, text);
  assert.equal(scan("stack-creator.mts", "const post = (signature" + ": Hex) => 1;"), 0);
  assert.equal(scan("stack-creator.mts", 'const signature = "' + fake + '";'), 1);
});

for (const conflict of [false, true]) {
  test(conflict ? "the scan refuses a fake key added only in a merge resolution" :
    "the scan skips files inherited from the base in a clean merge", t => {
    const { cwd, git } = history(t);
    const path = join(cwd, "example.mts");
    writeFileSync(path, "export const n = 0;\n");
    git("add", "example.mts");
    git("commit", "-qm", "start");
    git("switch", "-qc", "topic");
    writeFileSync(path, "export const n = 1;\n");
    git("commit", "-qam", "topic");
    git("switch", "-q", "base");
    if (conflict) writeFileSync(path, "export const n = 2;\n");
    writeFileSync(join(cwd, "other.json"), "{}\n");
    git("add", ".");
    git("commit", "-qm", "upstream");
    const base = git("rev-parse", "HEAD");
    git("switch", "-q", "topic");
    const fake = "0x" + "cd".repeat(32);
    if (conflict) {
      assert.throws(() => git("merge", "--no-edit", "base"));
      writeFileSync(path, fake + "\n");
      git("commit", "-qam", "resolve");
      writeFileSync(path, "export const n = 3;\n");
      git("commit", "-qam", "replace");
    } else git("merge", "--no-edit", "base");
    const result = spawnSync(process.execPath, [resolve("scan-stack.mts"), base], { cwd, encoding: "utf8" });
    assert.equal(result.status, conflict ? 1 : 0);
    if (conflict) assert.match(result.stderr, /example\.mts/);
    assert.ok(!(result.stdout + result.stderr).includes(fake));
  });
}
