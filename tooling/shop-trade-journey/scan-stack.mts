import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pins, anchors } from "./lib/stack-cache.mts";

const patterns = [
  /(?:^|[^a-z0-9])(?:0x)?[a-f0-9]{40,}(?![a-z0-9])/i,
  /(?:\/(?:Users|home|private\/tmp)\/|~\/|[a-z]:\\Users\\)/i,
  /https?:\/\/(?!(?:127\.0\.0\.1|192\.0\.2\.1)(?:[:/]|$))[\w[]|[\w.-]+@[\w.-]+\.[a-z]+/i,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:dev|com|net|org|io|zone|local|internal|invalid)\b/i,
  /-{5}BEGIN |(?:mnemonic|private[_-]?key|seed|signature|api[_-]?key)\s*["']?\s*[:=]\s*["']?\w+/i,
];

// Builder's Amoy proxy code hash and the EIP-4788 system contract are public.
const fixtureConstants = [
  "0xe8aa6287567a0945907cc65108e8b18ba8cd8bff5675eb3b3d405125525ed1cf",
  "0x000f3df6d732807ef1319fb7b8bb8522d0beac02",
];

function refuse(file: string, line?: number): never {
  const hidden = /[\x00-\x1f]/.test(file) || file.includes(hostname()) || patterns.some(re => re.test(file));
  console.error("Review", hidden ? "a sensitive filename" : file, line ? "added line " + line : "");
  throw Error();
}

function check(file: string, lines: string[]) {
  if (!/\.(?:mts|rs|md|toml)$/.test(file) || file.startsWith(".github/")) refuse(file);
  for (const [i, line] of [file, ...lines].entries()) {
    let value = line.replace(pins.amoy.hash, "").replace(pins.sepolia.hash, "");
    if (file === "tooling/shop-trade-journey/lib/stack-cache.mts")
      for (const hash of Object.values(anchors).flatMap(Object.values)) value = value.replace(hash, "");
    if (file === "tooling/shop-trade-journey/lib/stack-store.mts" || file === "tooling/shop-trade-journey/scan-stack.mts")
      for (const id of fixtureConstants) value = value.replace(id, "");
    if (value.includes("\0") || value.includes(hostname()) || patterns.some(re => re.test(value))) {
      refuse(file, i);
    }
  }
}

try {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const base = process.argv[2];
  if (!base || !/^[a-f0-9]{40}$/.test(base)) throw Error();
  for (const flags of [["--cached", base], []]) {
    const diff = (...args: string[]) => git("diff", "--no-ext-diff", "--no-textconv", ...flags, ...args);
    for (const file of diff("--name-only", "-z").split("\0").filter(Boolean)) {
      const patch = diff("-U0", "--", file);
      if (/^Binary files|^new file mode (?!100644)/m.test(patch)) refuse(file);
      check(file, patch.split("\n").filter(l => l.startsWith("+") && !l.startsWith("+++ ")));
    }
  }
  for (const file of git("ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    if (!lstatSync(file).isFile()) refuse(file);
    check(file, readFileSync(file, "utf8").split("\n"));
  }
  console.log("Public stack scan passed. Review names and fixture data by hand before sharing.");
} catch {
  console.error("Public stack scan failed. Check the base, file types and private data locally.");
  process.exitCode = 1;
}
