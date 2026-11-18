// Builds the field kit into field-kit/dist/ (static; serve.mjs serves it).
// Usage (from field-kit/): pnpm install && node build.mjs
// Needs node >= 22 and, unless SKIP_RUST=1 (reuses build/kit-engine.wasm), a Rust toolchain with the
// wasm32-unknown-unknown target (KIT_TOOLCHAIN, default nightly-2026-04-15). SKIP_TEST=1 skips the
// acceptance test at the end.
//  1. creator/controller.ts + glue/cell-glue.ts -> dist/cell.js (esbuild): the QuickJS source, the
//     postMessage worker's cell and the engine's default controller
//  2. the same controller.ts -> AssemblyScript (tools/to-as.mjs) -> dist/cell.wasm (asc); the page
//     validates it and injects fuel at load, as the engine would
//  3. engine-rs -> dist/kit-engine.wasm (validator + fuel injector)
//  4. vendor QuickJS-ng reactor -> validated, fuel injected (block mode), memory capped -> dist/qjs-fuel.wasm
//  5. web/ -> dist/, then dist/version.json (kit version + build date + hash of dist)
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { convert } from "./tools/to-as.mjs";
import { kitEngine, instrument } from "./web/cells.js";
import { QJS_MAX_PAGES, MAX_SOURCE } from "./web/layout.js";

const KIT = { kit: "movement-cell-field-kit", format: 2, version: "v2", label: "field kit v2 — final candidates" };
const kit = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(kit, "dist"), build = path.join(kit, "build");
const rel = (from, p) => path.relative(from, path.join(kit, p)).replace(/\\/g, "/");
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
fs.mkdirSync(path.join(build, "as"), { recursive: true });

// 1. JS cell
await esbuild.build({
  entryPoints: [path.join(kit, "glue/cell-glue.ts")], bundle: true, format: "iife", target: "es2020", minify: true,
  outfile: path.join(dist, "cell.js"), logLevel: "warning",
  alias: { "@creator": path.join(kit, "creator/controller.ts"), "@dcl/sdk/math": "@dcl/ecs-math", "@dcl/sdk/movement": path.join(kit, "sdk/movement.ts") },
});
const jsSize = fs.statSync(path.join(dist, "cell.js")).size;
if (jsSize > MAX_SOURCE) throw new Error(`cell.js is ${jsSize} B, over the QuickJS source limit`);
console.log(`[1] cell.js ${jsSize} B`);

// 2. TS -> AS -> wasm
{
  const asDir = path.join(build, "as");
  const { files, diags } = convert({ entry: path.join(kit, "creator/controller.ts"), tsconfig: path.join(kit, "creator/tsconfig.json") });
  const errors = diags.filter((d) => d.kind === "error");
  for (const e of errors) console.log(`  ${e.file}:${e.line}:${e.col} [${e.rule}] ${e.message}`);
  if (errors.length) throw new Error(`TS -> AS: ${errors.length} error(s)`);
  const fix = (t) => t.replaceAll("__AS_MATH__", rel(asDir, "as-sdk/math")).replaceAll("__AS_MOVEMENT__", rel(asDir, "as-sdk/movement"));
  for (const f of files) fs.writeFileSync(path.join(asDir, path.basename(f.path) === "controller.ts" ? "controller.ts" : path.basename(f.path)), fix(f.text));
  fs.writeFileSync(path.join(asDir, "glue.ts"), fix(fs.readFileSync(path.join(kit, "glue/as-glue.ts"), "utf8")));
  execFileSync(process.execPath, [path.join(kit, "node_modules/assemblyscript/bin/asc.js"), "glue.ts", "-O3", "--noAssert", "--runtime", "incremental",
    "--use", "abort=glue/cellAbort", "--outFile", "cell.wasm"], { cwd: asDir, stdio: "inherit" });
  const bytes = fs.readFileSync(path.join(asDir, "cell.wasm"));
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
  if (imports.length) throw new Error(`cell.wasm imports ${JSON.stringify(imports)}`);
  fs.copyFileSync(path.join(asDir, "cell.wasm"), path.join(dist, "cell.wasm"));
  console.log(`[2] TS -> AS: ${diags.filter((d) => d.kind === "rewrite").length} rewrites, 0 errors; cell.wasm ${bytes.length} B, no imports`);
}

// 3. engine (validator + fuel injector)
const engineOut = path.join(build, "kit-engine.wasm");
if (!process.env.SKIP_RUST) {
  const tc = process.env.KIT_TOOLCHAIN || "nightly-2026-04-15";
  execFileSync("cargo", [`+${tc}`, "build", "--release", "--target", "wasm32-unknown-unknown"], { cwd: path.join(kit, "engine-rs"), stdio: "inherit" });
  fs.copyFileSync(path.join(kit, "engine-rs/target/wasm32-unknown-unknown/release/kit_engine.wasm"), engineOut);
}
fs.copyFileSync(engineOut, path.join(dist, "kit-engine.wasm"));
console.log(`[3] kit-engine.wasm ${fs.statSync(engineOut).size} B`);

// 4. QuickJS: pre-instrumented here (75-110 ms in a browser, so not at load); the page pins it by hash
{
  const eng = await kitEngine(fs.readFileSync(engineOut));
  const src = fs.readFileSync(path.join(kit, "vendor/quickjs-ng-v0.18.0/qjs-wasi-reactor.wasm"));
  const t0 = performance.now();
  const out = instrument(eng, src, { maxPages: QJS_MAX_PAGES, initFuel: 0, trusted: true });
  fs.writeFileSync(path.join(dist, "qjs-fuel.wasm"), out);
  console.log(`[4] qjs-fuel.wasm ${src.length} -> ${out.length} B in ${(performance.now() - t0).toFixed(0)} ms (memory cap ${QJS_MAX_PAGES / 16} MiB)`);
}

// 5. page + version stamp
for (const f of fs.readdirSync(path.join(kit, "web"))) fs.copyFileSync(path.join(kit, "web", f), path.join(dist, f));
const hash = crypto.createHash("sha256");
for (const f of fs.readdirSync(dist).sort()) hash.update(f).update(fs.readFileSync(path.join(dist, f)));
const stamp = { ...KIT, builtAt: new Date().toISOString(), distHash: hash.digest("hex").slice(0, 8) };
{
  const d = new Date(), p = (n) => String(n).padStart(2, "0"), off = -d.getTimezoneOffset() / 60;
  stamp.builtLocal = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (UTC${off >= 0 ? "+" : ""}${off})`;
}
stamp.text = `${stamp.label} · built ${stamp.builtLocal} · dist ${stamp.distHash}`;
fs.writeFileSync(path.join(dist, "version.json"), JSON.stringify(stamp, null, 1));
let total = 0;
for (const f of fs.readdirSync(dist)) { const s = fs.statSync(path.join(dist, f)).size; total += s; console.log(`    ${f.padEnd(18)} ${s}`); }
console.log(`[5] dist ${total} B: ${stamp.text}`);

if (!process.env.SKIP_TEST) execFileSync(process.execPath, [path.join(kit, "tests/node-acceptance.mjs")], { stdio: "inherit" });
