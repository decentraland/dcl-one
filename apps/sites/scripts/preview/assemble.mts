// Writes a website preview as a Cloudflare Worker: the client files, the worker and its Wrangler configuration.
// Usage: node scripts/preview/assemble.mts <output dir>, after `pnpm run build` and the preview worker build.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMMUTABLE } from "./serve.ts";

export const DEFAULT_WORKER = "dcl-one-sites-preview";
// Node's modules in the worker need a date from 2026-08-04, the first with nodejs_compat on by default.
export const COMPATIBILITY_DATE = "2026-09-01";

// Cloudflare's limits on the Workers Paid plan, checked here so a build over one fails before the upload.
const MAX_WORKER_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_HEADER_RULES = 100;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? files(file) : [file];
  });
}

// Keep the Worker in front of error page rewrites and the avatar proxy. Other paths reach it on an asset miss.
export function wranglerConfig(worker: string): string {
  return [
    `name = ${JSON.stringify(worker)}`,
    'main = "worker.js"',
    "no_bundle = true",
    `compatibility_date = "${COMPATIBILITY_DATE}"`,
    'compatibility_flags = ["nodejs_compat"]',
    "workers_dev = true",
    "preview_urls = true",
    "",
    "[assets]",
    'directory = "client"',
    'binding = "ASSETS"',
    'run_worker_first = ["/errors/*", "/assets/avatar-preview/*"]',
    "",
    "[previews]",
    "",
  ].join("\n");
}

// Direct asset responses skip the Worker. Public files keep their names across builds.
function writeHeaders(app: string, client: string, all: string[]): void {
  const rules = [`/assets/*\n  Cache-Control: ${IMMUTABLE}`];
  for (const file of all) {
    const name = path.relative(client, file).split(path.sep).join("/");
    if (!name.startsWith("assets/") || !fs.existsSync(path.join(app, "public", name))) continue;
    if (name.length >= 2000 || !/^[a-zA-Z0-9_./-]+$/.test(name)) throw new Error(`Invalid preview cache rule for ${name}`);
    rules.push(`/${name}\n  ! Cache-Control\n  Cache-Control: public, max-age=0, must-revalidate`);
  }
  // Cloudflare ignores excess rules, which would make a copied file immutable.
  if (rules.length > MAX_HEADER_RULES) throw new Error(`Preview exceeds Cloudflare's ${MAX_HEADER_RULES} header rules`);
  fs.writeFileSync(path.join(client, "_headers"), `${rules.join("\n")}\n`, { flag: "wx" });
}

export function assemble(app: string, out: string, worker = DEFAULT_WORKER): void {
  fs.rmSync(out, { recursive: true, force: true });
  const client = path.join(out, "client");
  fs.cpSync(path.join(app, "build/client"), client, { recursive: true });
  const all = files(client);
  writeHeaders(app, client, all);
  const large = all.find((file) => fs.statSync(file).size > MAX_FILE_BYTES);
  if (large) throw new Error(`${path.relative(client, large)} is over Cloudflare's 25 MiB file limit`);
  if (all.length > MAX_FILES) throw new Error(`${all.length} client files are over Cloudflare's ${MAX_FILES} file limit`);
  const bundle = path.join(app, "build/preview-worker/_worker.js");
  if (fs.statSync(bundle).size > MAX_WORKER_BYTES) throw new Error("The preview worker is over Cloudflare's 64 MiB limit");
  fs.copyFileSync(bundle, path.join(out, "worker.js"));
  fs.writeFileSync(path.join(out, "wrangler.toml"), wranglerConfig(worker));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) {
    console.error("Usage: node scripts/preview/assemble.mts <output dir>");
    process.exit(1);
  }
  assemble(fileURLToPath(new URL("../..", import.meta.url)), path.resolve(out), process.env.SITES_PREVIEW_WORKER || DEFAULT_WORKER);
  console.log(`[preview] ${out}`);
}
