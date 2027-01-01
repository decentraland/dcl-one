import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pins } from "./lib/stack-cache.mts";

const patterns = [
  /(?:^|[^a-z0-9])(?:0x)?[a-f0-9]{40,}(?![a-z0-9])/i,
  /(?:\/(?:Users|home|private\/tmp)\/|~\/|[a-z]:\\Users\\)/i,
  /https?:\/\/(?!(?:127\.0\.0\.1|192\.0\.2\.1)(?:[:/]|$))[\w[]|[\w.-]+@[\w.-]+\.[a-z]+/i,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:dev|com|net|org|io|zone|local|internal|invalid)\b/i,
  /-{5}BEGIN |(?:mnemonic|private[_-]?key|seed|signature|api[_-]?key)\s*["']?\s*[:=]\s*["']?\w+/i,
];

function check(file: string, lines: string[]) {
  if (!/\.(?:mts|rs|md|toml)$/.test(file) || file.startsWith(".github/")) throw Error();
  for (const [i, line] of [file, ...lines].entries()) {
    const value = line.replace(pins.amoy.hash, "").replace(pins.sepolia.hash, "");
    if (value.includes("\0") || value.includes(hostname()) || patterns.some(re => re.test(value))) {
      console.error("Review file or added line", i);
      throw Error();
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
      if (/^Binary files|^new file mode (?!100644)/m.test(patch)) throw Error();
      check(file, patch.split("\n").filter(l => l.startsWith("+") && !l.startsWith("+++ ")));
    }
  }
  for (const file of git("ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    if (!lstatSync(file).isFile()) throw Error();
    check(file, readFileSync(file, "utf8").split("\n"));
  }
  console.log("Public stack scan passed. Review names and fixture data by hand before sharing.");
} catch {
  console.error("Public stack scan failed. Check the base, file types and private data locally.");
  process.exitCode = 1;
}
