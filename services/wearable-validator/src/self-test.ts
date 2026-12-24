/**
 * What the deployed container can do, one JSON line per part: a signed claim (the secret, the route, the flag and the
 * clock), a fixture item rendered twice to the same pictures, one model call. `self-test [claim] [render] [model]
 * [--out <dir>]`; no part named runs `render` and `model`. `claim` runs only when named: it claims a real request when
 * one is open and holds it until its lease lapses. A part whose settings are missing is skipped, not failed, so the
 * image's smoke test runs `render` with no secrets. Exits 1 when a part that ran failed.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { composeConfigProviders, createConfigComponent, createDotEnvConfigComponent } from "@well-known-components/env-config-provider";
import { createLogComponent } from "@well-known-components/logger";
import { manifest, validate, type CaptureRecord, type Input, type Result } from "@dcl-regenesislabs/wearable-validator";
import { createBuilderComponent } from "./adapters/builder.js";
import { createRendererComponent } from "./adapters/renderer.js";
import { createReviewer, NO_MODEL_REASON } from "./adapters/reviewer.js";

type Part = "claim" | "render" | "model";
const PARTS: Part[] = ["claim", "render", "model"];
const DEFAULT_PARTS: Part[] = ["render", "model"];
const FIXTURES = resolve(import.meta.dirname, "../fixtures");

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt >= 0 ? args[outAt + 1] : undefined;
const rest = args.filter((_, i) => outAt < 0 || (i !== outAt && i !== outAt + 1));
const named = rest.filter((arg) => PARTS.includes(arg as Part)) as Part[];
const unknown = rest.filter((arg) => !PARTS.includes(arg as Part));
if (unknown.length || (outAt >= 0 && !out)) {
  console.error(`usage: self-test [claim] [render] [model] [--out <dir>]; unknown: ${unknown.join(" ") || "--out needs a folder"}`);
  process.exit(2);
}
const parts = new Set(named.length ? named : DEFAULT_PARTS);

const config = composeConfigProviders(createConfigComponent(process.env), await createDotEnvConfigComponent({ path: [resolve(import.meta.dirname, "../.env.default")] }));
// the parts' own lines are the output: the components' logs go to stderr
const logs = await createLogComponent({ config: createConfigComponent({ LOG_LEVEL: "WARN" }) });
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
let failed = false;

function report(part: Part, fields: Record<string, unknown>): void {
  if (fields.ok === false) failed = true;
  console.log(JSON.stringify({ part, ...fields }));
}

async function claim(): Promise<void> {
  if (!(await config.getString("BUILDER_API_URL")) || !(await config.getString("WEARABLE_VALIDATOR_CALLBACK_SECRET"))) {
    return report("claim", { ok: null, skipped: "BUILDER_API_URL or WEARABLE_VALIDATOR_CALLBACK_SECRET is not set" });
  }
  const started = Date.now();
  try {
    const builder = await createBuilderComponent({ config, logs });
    const claimed = (await builder.claim()) as { validationId?: unknown } | undefined;
    // a real request claimed here is not worked on: the Builder offers it again once its lease lapses
    report("claim", { ok: true, ms: Date.now() - started, ...(claimed ? { claimed: String(claimed.validationId), note: "freed when its lease lapses" } : { claimed: null }) });
  } catch (error) {
    report("claim", { ok: false, ms: Date.now() - started, error: reasonOf(error) });
  }
}

async function fixture(): Promise<Input> {
  const bodyShapes = manifest.rendering.bodyShapes;
  return {
    files: new Map([["hat.glb", new Uint8Array(await readFile(join(FIXTURES, "hat.glb")))], ["thumbnail.png", new Uint8Array(await readFile(join(FIXTURES, "thumbnail.png")))]]),
    metadata: {
      id: "urn:decentraland:off-chain:self-test:hat",
      name: "Self-test hat",
      description: "",
      thumbnail: "thumbnail.png",
      data: { category: "hat", tags: [], hides: [], replaces: [], representations: [{ bodyShapes, mainFile: "hat.glb", contents: ["hat.glb"], overrideHides: [], overrideReplaces: [] }] }
    }
  };
}

async function save(captures: CaptureRecord[]): Promise<void> {
  if (!out) return;
  await mkdir(out, { recursive: true });
  for (const capture of captures) await writeFile(join(out, `${capture.request.id}.png`), capture.bytes);
}

const row = (result: Result, check: string) => result.checks.find((entry) => entry.check === check);

async function renderAndAsk(): Promise<void> {
  if (!(await config.getString("DCL_PEER_BASE"))) {
    if (parts.has("render")) report("render", { ok: null, skipped: "DCL_PEER_BASE is not set" });
    if (parts.has("model")) report("model", { ok: null, skipped: "nothing to show the model: DCL_PEER_BASE is not set" });
    return;
  }
  const renderer = await createRendererComponent({ config, logs });
  const drawer = await renderer.forItem("self-test");
  const input = await fixture();
  let captures: CaptureRecord[] = [];
  try {
    if (parts.has("render")) {
      const started = Date.now();
      const result = await validate(input, { checks: ["render-valid"], services: { renderer: drawer } });
      const valid = row(result, "render-valid");
      await save(result.captures);
      const ms = Date.now() - started;
      // the same pictures again from the now warm renderer: a fresh process's first job must not draw differently
      const again = await validate(input, { checks: ["render-valid"], services: { renderer: drawer } });
      captures = result.captures;
      const changed = captures.filter((capture) => again.captures.find((other) => other.request.id === capture.request.id)?.sha256 !== capture.sha256).map((capture) => capture.request.id);
      const passed = (entry: ReturnType<typeof row>) => entry?.status === "passed" || entry?.status === "warning";
      report("render", {
        ok: passed(valid) && passed(row(again, "render-valid")) && changed.length === 0,
        ms,
        status: valid?.status,
        measured: valid?.measured ?? valid?.skipReason,
        views: captures.map((capture) => capture.request.id),
        ...(changed.length ? { changedOnRepeat: changed } : {})
      });
    }
    if (parts.has("model")) {
      const reviewer = await createReviewer({ config, logs });
      const started = Date.now();
      const result = await validate(input, { checks: ["thumbnail-honesty"], services: { renderer: drawer, reviewer }, captures });
      await save(result.captures);
      const honesty = row(result, "thumbnail-honesty");
      if (honesty?.skipReason === NO_MODEL_REASON) report("model", { ok: null, skipped: "ANTHROPIC_OAUTH_SETUP_TOKEN is not set" });
      // a verdict of any kind is an answer; only a call that did not finish is a failure
      else report("model", { ok: honesty?.status !== "errored" && honesty?.status !== "skipped", ms: Date.now() - started, status: honesty?.status, model: honesty?.review?.model, reason: honesty?.skipReason });
    }
  } catch (error) {
    report(parts.has("render") && !captures.length ? "render" : "model", { ok: false, error: reasonOf(error) });
  } finally {
    await renderer.stop();
  }
}

if (parts.has("claim")) await claim();
if (parts.has("render") || parts.has("model")) await renderAndAsk();
process.exit(failed ? 1 : 0);
