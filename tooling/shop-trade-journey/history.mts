// Makes one folder to host, with every run in a folder of runs: index.html, and the pictures and videos it shows. What the
// page no longer shows goes away from it, so a host that mirrors the folder drops it too. The traces and run.json stay out.
//   node history.mts <folder of runs> <folder to make> [--top <batch>] [--note <text>]
// A catalogue.html already in the folder to make stays there, and the page links to it.
import { constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Page } from "playwright-core";
import { launch } from "./lib/browser.mts";
import { batchesIn, holdsRuns, inOrder, kept, noLinks, overlap, packMissing, packOf, packPath, realPlace, renderHistory } from "./lib/history.mts";

/** What a host may take in one file. */
const MAX_MIB = 32;
const PICTURE_WIDTH = 1440;

const { positionals, values } = parseArgs({ allowPositionals: true, options: { top: { type: "string" }, note: { type: "string" } } });
const [from, to] = positionals.map((a) => resolve(a));
if (!from || !to) throw new Error("usage: node history.mts <folder of runs> <folder to make> [--top <batch>] [--note <text>]");
// It deletes what the page doesn't show from the folder it makes, which must never be where the runs are.
if (overlap(realPlace(from), realPlace(join(to, "runs")))) throw new Error("the folder to make can't hold the folder of runs, nor be in it");
if (holdsRuns(join(to, "runs"))) throw new Error("the folder to make already holds runs of its own, with their run.json");
const batches = inOrder(batchesIn(from), values.top);
const runs = batches.flatMap((b, age) => b.rows.flatMap((r) => ("run" in r ? [kept(r, age)] : [])));
for (const path of [join(to, "runs"), join(to, "index.html"), ...runs.map((r) => join(from, r.folder))]) noLinks(path);
const videos = runs.flatMap((r) => r.videos.map((v) => `${r.folder}/${v}`));
const packs = runs.filter((r) => r.pictures.length);
const files = [...videos.map((v) => `runs/${v}`), ...packs.map((r) => packPath(r.folder))];
const wanted = new Set(files);
mkdirSync(join(to, "runs"), { recursive: true });
for (const e of readdirSync(join(to, "runs"), { recursive: true, withFileTypes: true })) {
  const path = join(e.parentPath, e.name);
  if (e.isFile() && !wanted.has(relative(to, path))) rmSync(path);
}
for (const folder of new Set(files.map((f) => dirname(f)))) mkdirSync(join(to, folder), { recursive: true });
for (const v of videos) copyFileSync(join(from, v), join(to, "runs", v), constants.COPYFILE_FICLONE);

// The pictures of a run that ended never change, so a pack already made stays.
const missing = packs.filter((r) => packMissing(join(to, packPath(r.folder)), join(from, r.folder, "run.json")));
const browser = missing.length ? await launch() : null;
/** The browser that takes the pictures also makes the small ones, so the tool needs no image library. */
async function small(page: Page, picture: string): Promise<string> {
  return page.evaluate(async ({ png, width }) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const scale = Math.min(1, width / image.width);
    const canvas = new OffscreenCanvas(Math.round(image.width * scale), Math.round(image.height * scale));
    const draw = canvas.getContext("2d")!;
    draw.imageSmoothingQuality = "high";
    draw.drawImage(image, 0, 0, canvas.width, canvas.height);
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/webp", quality: 0.8 })).arrayBuffer());
    return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
  }, { png: readFileSync(picture, "base64"), width: PICTURE_WIDTH });
}
try {
  const page = await browser?.newPage();
  for (const r of missing) {
    const pack: Record<string, string> = {};
    for (const name of r.pictures) pack[name] = await small(page!, join(from, r.folder, name));
    writeFileSync(join(to, packPath(r.folder)), packOf(r.folder, pack));
  }
} finally {
  await browser?.close();
}
for (const f of files) {
  const mib = statSync(join(to, f)).size / 2 ** 20;
  if (mib > MAX_MIB) throw new Error(`${f} is ${mib.toFixed(0)} MiB, and a file may have ${MAX_MIB}`);
}
writeFileSync(join(to, "index.html"), renderHistory(batches, { note: values.note, catalogue: existsSync(join(to, "catalogue.html")) ? "catalogue.html" : "" }));
console.log(`${join(to, "index.html")}: ${batches.length} batches, ${files.length} files`);
