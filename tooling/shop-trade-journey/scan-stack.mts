import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pins, anchors } from "./lib/stack-cache.mts";

const patterns = [
  /[a-f0-9]{40,}/i,
  /(?:\/(?:Users|home|private\/tmp)\/|~\/|[a-z]:\\Users\\)/i,
  /https?:\/\/(?!(?:127\.0\.0\.1|192\.0\.2\.1)(?:[:/]|$))[\w[]|[\w.-]+@[\w.-]+\.[a-z]+/i,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:dev|com|net|org|io|zone|local|internal|invalid)\b/i,
  /-{5}BEGIN |(?:mnemonic|private[_-]?key|seed|signature|api[_-]?key)\s*["']?\s*[:=]\s*["']?\w+/i,
];

// Public fixture hashes, system contracts and the pinned MANA proxy's implementation and slot.
const fixtureConstants = [
  "0x64593ecff9ad11ece3f9bb762b79d760f1d00f200df2b6fad98277d0d849d2ca",
  "0x0000f90827f1c53a10cb7a02335b175320002935",
  "0x00000961ef480eb55e80d19ad83579a64c007002",
  "0x0000bbddc7ce488642fb579f8b00f3a590007251",
  "0x6d6da988334cf86c422a45cd3ad67d6eda5d0073",
  "0xbaab7dbf64751104133af04abc7d9979f0fda3b059a322a8333f533d3f32bf7f",
  "0xe8aa6287567a0945907cc65108e8b18ba8cd8bff5675eb3b3d405125525ed1cf",
  "0x000f3df6d732807ef1319fb7b8bb8522d0beac02",
];

// What the local cases say in public, one exact text for one file: public contracts, storage slots and events, and code that only
// looks like a signature's value.
const publicTexts: Record<string, string[]> = {
  "lib/stack-credits.mts": [
    '"0x7ad72b9f944ea9793cf4055d88f81138cc2c63a0"',
    '"0xad2542b52072559863dcfcfd3d04c7f9c27b74598e3da125624e54a9eb871aa"',
    '"0x5c19454b44b4df0b8b565696e7bc2c96f9fbb886957b8f894cbcf2354dde490f"',
    '"0x6c951072980beb250efda65b7613c760c49581fe6961776af0a4bf2d9bf12638"',
    '"0x5e98eefe832b6359c94d8da5ab8ba534f65978761e34b6167f04f0ad43cbb5b8"',
    '"0xf5fea78853e2d309fc38f20d53b1f4fee28634d642a673c3bf77beb7816f694a"',
    '"0x4bb366f04576df20f62f14c6ee24fc33ef1fb2eacf45957e90183d646c5b2b9e"',
    "{ id: string; signature: Hex }",
  ],
  "lib/stack-credits.test.mts": [
    '"0x0000000000000000000000000000000000000000"',
    '"0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c"',
    '"0xe36abc9ec616c83caaa386541380829106149d68"',
    '"0x84c682b1b862859730446bca5b853a5693aefc84"',
    '"0xc9a9c416fbfd424d09e3f905142799abb10c2fa7"',
    '"0x5e359ebd4cc379f46020fac720261dc9c1d80404"',
    '"0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179"',
    '"0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373"',
    'customExternalCallSignature: "0x",',
    "const signature = await (change.by ?? signer).signMessage(",
  ],
  "lib/stack-cases.test.mts": [
    '"0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c"',
    '"0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179"',
    '"0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373"',
    'customExternalCallSignature: "0x",',
    "signature: await desk.signMessage(",
  ],
  "lib/stack-run.test.mts": ['"0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c"'],
  "lib/stack-creator.mts": ["const post = (signature: Hex) =>", "checkPost(signature: Hex, input: unknown)"],
  "lib/stack-creator.test.mts": ["const signature = await a.signTypedData(", "x.signature = zeroHash;"],
  "lib/stack-trade-slots.test.mts": ["signature = word(9),"],
};

function refuse(file: string, line?: number): never {
  const hidden = /[\x00-\x1f]/.test(file) || file.includes(hostname()) || patterns.some(re => re.test(file));
  console.error("Review", hidden ? "a sensitive filename" : file, line ? "added line " + line : "");
  throw Error();
}

function sensitive(value: string) {
  return value.includes("\0") || value.includes(hostname()) || patterns.some(re => re.test(value));
}

function check(file: string, lines: string[]) {
  const planner = file === "tooling/catalyst-test-targets.py" || file === "tooling/tests/test_catalyst_test_targets.py";
  if ((!planner && !/\.(?:mts|rs|md|toml)$/.test(file)) || file.startsWith(".github/")) refuse(file);
  for (const [i, line] of [file, ...lines].entries()) {
    let value = line.replace(pins.amoy.hash, "").replace(pins.sepolia.hash, "");
    if (file === "tooling/shop-trade-journey/lib/stack-cache.mts")
      for (const hash of Object.values(anchors).flatMap(Object.values)) value = value.replace(hash, "");
    if (["lib/stack-store.mts", "uc-01h-reads.mts", "scan-stack.mts"].some(path => file === "tooling/shop-trade-journey/" + path))
      for (const id of fixtureConstants) value = value.replace('"' + id + '"', "");
    for (const [name, texts] of Object.entries(publicTexts))
      if (file === "tooling/shop-trade-journey/" + name || file === "tooling/shop-trade-journey/scan-stack.mts")
        for (const text of texts) value = value.replaceAll(text, "");
    if (sensitive(value)) refuse(file, i);
  }
}

try {
  const git = (...args: string[]) => execFileSync("git", ["--literal-pathspecs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const base = process.argv[2];
  if (!base || !/^[a-f0-9]{40}$/.test(base)) throw Error();
  const ranges = [{ flags: ["--cached", base], parents: 1 }, { flags: [], parents: 1 }];
  if (git("cat-file", "-t", base).trim() === "commit") {
    ranges.push({ flags: ["--cached", "HEAD"], parents: 1 });
    const range = base + "..HEAD";
    const messages = git("log", "--no-color", "--no-show-signature", "--format=%B", range);
    for (const line of messages.split(/\r?\n/)) {
      // Only the address of a co-author is let through.
      if (sensitive(line.replace(/^(Co-authored-by:\s+[^<>]+)<[^<>\s]+@[^<>\s]+>\s*$/i, "$1"))) refuse("commit message");
    }
    for (const row of git("rev-list", "--parents", range).trim().split("\n").filter(Boolean)) {
      const [commit, ...parents] = row.split(" ");
      if (parents.length > 1) {
        ranges.push({ flags: ["--no-commit-id", "--cc", "-r", commit], parents: parents.length });
      } else {
        ranges.push({ flags: [parents[0] ?? git("hash-object", "-t", "tree", "--stdin").trim(), commit], parents: 1 });
      }
    }
  }
  for (const { flags, parents } of ranges) {
    const diff = (...args: string[]) => git(parents > 1 ? "diff-tree" : "diff",
      "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", ...flags, ...args);
    for (const file of diff("--name-only", "-z").split("\0").filter(Boolean)) {
      const patch = diff("-U0", "--", file);
      if (/^Binary files|^new file mode (?!100644)/m.test(patch)) refuse(file);
      const lines = patch.split("\n");
      // A combined patch has one column per parent. Only all-plus lines are new to every parent.
      const first = lines.findIndex(line => line.startsWith("@".repeat(parents + 1) + " "));
      check(file, first < 0 ? [] : lines.slice(first).filter(line => line.startsWith("+".repeat(parents))));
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
