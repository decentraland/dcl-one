// Builds the three cell artifacts into build/: AssemblyScript wasm, Porffor wasm, plain JS
// (types stripped; QuickJS and the plain-JS baseline run it), plus the QuickJS bundle.
import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import fs from "node:fs";

const sh = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32" });
fs.mkdirSync("build", { recursive: true });
let t = Date.now();
sh("pnpm", ["exec", "asc", "cell/movement.ts", "-O3", "--noAssert", "--runtime", "stub", "--outFile", "build/movement.as.wasm"]);
console.log(`asc: ${Date.now() - t} ms`);
fs.writeFileSync("build/movement.plain.js", stripTypeScriptTypes(fs.readFileSync("cell/movement.plain.ts", "utf8")));
t = Date.now();
// Porffor's -t (TypeScript) mode emits invalid wasm for this file in 0.61.13; compile the stripped JS.
sh("pnpm", ["exec", "porf", "wasm", "-O1", "--module", "build/movement.plain.js", "build/movement.porf.wasm"]);
console.log(`porf: ${Date.now() - t} ms`);
sh("pnpm", ["exec", "esbuild", "web/qjs-entry.js", "--bundle", "--format=esm", "--minify", "--outfile=build/qjs-cell.js"]);
for (const f of fs.readdirSync("build")) console.log(f.padEnd(24), fs.statSync(`build/${f}`).size, "bytes");
