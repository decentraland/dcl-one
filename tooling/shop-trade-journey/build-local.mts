import { AMOY_CREDITS_MANAGER } from "./lib/contracts.mts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const shop = "services/catalyst/target/debug/examples/shop_local";
const sites = "apps/sites/build";

export function cleanRevision(cwd = root) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"))
    throw Error("The local Shop needs a clean worktree");
  return git("rev-parse", "HEAD");
}

// Bind the complete Sites tree and the example to the same successful local build.
export function fingerprint(cwd: string, revision: string) {
  const hash = createHash("sha256");
  function add(name: string) {
    const path = join(cwd, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) add(join(name, entry));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([name, stat.size])).update(readFileSync(path));
    } else throw Error("Unexpected build entry");
  }
  add(sites);
  add(shop);
  return revision + " " + hash.digest("hex");
}

export function verifyBuilds(revision: string, cwd = root) {
  if (readFileSync(join(cwd, shop + ".build"), "utf8") !== fingerprint(cwd, revision))
    throw Error("Rebuild Sites and Shop for this commit");
}

export function buildEnvironment(cwd: string, revision: string, inherited = process.env) {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ".env*"], { cwd, encoding: "utf8" }).split("\0");
  if (readdirSync(cwd).some(name => /^\.env/i.test(name) && !tracked.includes(name)))
    throw Error("Use a Sites checkout without untracked environment files");
  const clean = Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^VITE_/i.test(name)));
  return { ...clean, VITE_CREATORS_ENV: "dev", VITE_SHOP_CHAIN_ID: "80002",
    VITE_SHOP_ETHEREUM_CHAIN_ID: "11155111", VITE_SHOP_CREDITS_MANAGER: AMOY_CREDITS_MANAGER, SHOP_LOCAL_REVISION: revision };
}

if (import.meta.main) {
  const revision = cleanRevision();
  const env = buildEnvironment(join(root, "apps/sites"), revision);
  execFileSync("pnpm", ["run", "build"], { cwd: join(root, "apps/sites"), env, stdio: "inherit" });
  if (cleanRevision() !== revision) throw Error("Checkout changed during the Sites build");
  execFileSync("cargo", ["build", "--locked", "--target-dir", "target", "-p", "catalyst",
    "--example", "shop_local"], { cwd: join(root, "services/catalyst"), env, stdio: "inherit" });
  const result = fingerprint(root, revision);
  if (cleanRevision() !== revision) throw Error("Checkout changed during the Shop build");
  writeFileSync(join(root, shop + ".build"), result);
  console.log("Built Sites and Shop at", revision);
}
