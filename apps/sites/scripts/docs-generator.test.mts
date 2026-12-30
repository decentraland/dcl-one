import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { updateCommsDocs } from "./docs-comms-prose.mts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "docs-generator-"));
const source = path.join(root, "source");
const output = path.join(root, "output");
const fallback = "creator/images/wearables-and-emotes/creating-wearables/19_skin_uv.webp";
const write = (base: string, rel: string, data: string | Buffer) => {
  const dest = path.join(base, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, data);
};
const run = (check = false) => spawnSync(process.execPath, ["scripts/gen-docs-content.mts", ...(check ? ["--check"] : [])], {
  cwd: process.cwd(), env: { ...process.env, SRC_DOCS: source, OUT: output }, encoding: "utf8",
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it("repairs upstream content, validates links and pinned media, and detects drift", () => {
  write(source, "player/README.md", "# Welcome\n\n[Account](https://docs.decentraland.org/faqs/my-account)\n[Original](https://decentraland.org/whitepaper.pdf) [Update](https://decentraland.org/whitepaper2.pdf#page=3)\n");
  write(source, "player/faqs/my-account.md", "# Account\n");
  write(source, "creator/storage.md", "# Server data\n\n[Open Storage](https://decentraland.org/storage)\n");
  const revisedPage = "player/decentraland-in-world/overview.md";
  const originalOverview = "# Overview\r\n\r\nExplore Genesis City and it's archipelago of off-map Worlds.\r\n";
  write(source, revisedPage, originalOverview);
  write(source, "creator/README.md", '---\ndescription: >-\n  Build scenes,\n  wearables and emotes.\n---\n# Creator\n\n![\x01](images/pic.webp)\n\n\\\x01src="../images/wearables-and-emotes/creating-wearables/19\\_skin\\_uv.png"width="600"/>\n\n![Revocations Committee](https://github.com/lordlikedao/documentation/blob/main/static/images/DAO%20Organizational%20Chart/Revocation.png?raw=true)\n');
  write(source, "creator/images/pic.webp", "image");
  write(source, "player/images/favicon.ico", "icon");
  write(source, "player/images/DAO Organizational Chart/Revocation.webp", "chart");
  write(output, fallback, fs.readFileSync(path.join(process.cwd(), "content/docs", fallback)));
  execFileSync("git", ["init", "-q", source]);
  execFileSync("git", ["-C", source, "add", "."]);
  execFileSync("git", ["-C", source, "-c", "user.name=Docs test", "-c", "user.email=docs-test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]);
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  const player = fs.readFileSync(path.join(output, "player/index.md"), "utf8");
  expect(fs.readFileSync(path.join(output, "creator/storage/index.md"), "utf8")).toContain("[Open Storage](/storage)");
  const creator = fs.readFileSync(path.join(output, "creator/index.md"), "utf8");
  expect(player).toContain("/docs/player/faqs/my-account/");
  expect(player).toContain("[Original](/whitepaper.pdf) [Update](/whitepaper2.pdf#page=3)");
  expect(creator).toContain(`![Avatar skin UV map](/docs/${fallback})`);
  expect(creator).toContain("/docs/player/images/DAO%20Organizational%20Chart/Revocation.webp");
  expect(creator).not.toContain("\x01");
  expect(creator.startsWith("> Build scenes, wearables and emotes.\n")).toBe(true);
  const index = JSON.parse(fs.readFileSync(path.join(output, "search-index.json"), "utf8")) as { url: string; description: string }[];
  expect(index.find((entry) => entry.url === "/docs/creator/")?.description).toBe("Build scenes, wearables and emotes.");
  const overview = fs.readFileSync(path.join(output, "player/decentraland-in-world/overview/index.md"), "utf8");
  expect(overview).toContain("and its off-map Worlds");
  expect(run(true).status).toBe(0);

  write(source, revisedPage, "# Overview\n\nExplore the city and nearby worlds.\n");
  for (const check of [false, true]) {
    const stale = run(check);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain(`comms prose rule did not match in ${revisedPage}`);
  }
  write(source, revisedPage, originalOverview);

  fs.unlinkSync(path.join(output, fallback));
  expect(run(true).stderr).toContain("missing or altered pinned image");
  write(source, "player/README.md", "# Welcome\n\n[broken](/missing.md)\n");
  expect(run(true).stderr).toContain("broken local reference");
}, 30000);

it("preserves upstream additions around the reviewed main realm paragraphs", () => {
  const added = "## Realm availability\n\nCustom realm configuration can vary.";
  const input = [
    "Decentraland has as many realms as there are Catalyst nodes.",
    '<img src="/docs/contributor/.gitbook/assets/main-realm.webp" width="800"/>',
    "The [realm provider](https://github.com/decentraland/realm-provider) exposes realm information.",
    "The MAIN communications service is accessed through a WebSocket connector.",
    "[NATS](https://nats.io/) functions as a broadcasting system.",
    "This new paragraph is independent of the old service description.",
    "The Archipelago stats service shares the same API implementation.",
    "The [LiveKit](/docs/contributor/communications/transport-types/livekit/) Cloud platform handles media.",
    "The fundamental concept derived from the MAIN realm is shared communications.",
    added,
  ].join("\n\n");
  const revised = updateCommsDocs("contributor/communications/main-realm.md", input);
  expect(revised).toContain("Pulse handles player movement and clustering");
  expect(revised).toContain("This new paragraph is independent of the old service description.");
  expect(revised).toContain(added);
});

const insightsSource = "creator/sdk7/debugging/scene-insights.md";
const upstreamMetrics = [
  "First list metrics that have data, then query a series:",
  "",
  "```bash",
  "npx sdk-commands scene-insights metrics --json",
  "npx sdk-commands scene-insights metrics cpu.percent --from 2h --step 60 --json",
  "npx sdk-commands scene-insights metrics mem.heap_used --from 2h --step 60 --json",
  "```",
  "",
  "`--step` sets the bucket size in seconds. Available metrics depend on the engine version and scene activity. Metric discovery and `executions` default to the last 24 hours. Use `--execution EXECUTION_ID` on a metric series to isolate a run.",
  "",
  "| Metric | What it tells you |",
  "| --- | --- |",
  "| `cpu.percent` | Execution-thread CPU as a percentage of one core; sustained values near 100% suggest that thread is busy |",
  "| `cpu.run_ms` | CPU time spent in `onStart`/`onUpdate`, not wall-clock latency |",
  "| `mem.heap_used`, `mem.heap_limit`, `mem.external_bytes` | JavaScript heap use, heap ceiling, and V8 external memory |",
  "| `logs.lines`, `logs.bytes` | Console output before rate limits; useful for spotting excessive logging |",
  "| `fetch.failed`, `storage.failed` | Request-send errors for outbound HTTP or storage calls; correlate with error logs |",
  "| `fetch.status_4xx`, `fetch.status_5xx` | HTTP error responses; these are not counted as `fetch.failed` |",
  "| `logs.dropped` | Lines discarded by the engine's per-tick log budget |",
  "| `comms.msgs_out`, `comms.bytes_out` | Messages and bytes sent to players |",
  "",
  "CPU metrics do not measure the entire server, and memory metrics are not the process's total memory or container limit. Compare the same execution, time window, and workload before diagnosing a leak or performance problem.",
  "",
  "Gauges return `avg` and `max` per bucket. Sums return `sum` and a per-second `rate`. A `null` point means no stored sample, not zero usage; idle scenes, delays, and collection failures can all cause gaps.",
].join("\n");

const upstreamInsights = [
  "`executionId` identifies a server run; `entityId` identifies the deployed scene version. A new execution can mean an idle stop/start, a rollout, or a crash. Check surrounding logs before concluding that it crashed.",
  upstreamMetrics,
  "| Daily scene log quota | Soft cap of 500,000 lines or 128 MiB per server process; resets at 00:00 UTC |",
  "Daily quota counters are kept in memory. A server-process restart or a scene moving to another replica also resets its counters, so the daily quota is an approximate cap across such changes.",
  "Rate limits and daily quotas drop excess logs; dropped lines cannot be retrieved later. Engine warning messages report drops and quota resets. Reaching the daily quota stops additional log persistence until the reset; the scene keeps running. Reduce repeated per-frame logging so useful messages fit within the budget.",
].join("\n\n");

it("should preserve the hosted lifecycle and quota guidance on sync", () => {
  const page = fs.readFileSync("content/docs/creator/sdk7/debugging/scene-insights/index.md", "utf8");
  const generated = updateCommsDocs(insightsSource, upstreamInsights);
  const logs = page.slice(page.indexOf("`executionId` identifies"), page.indexOf("Add `--json` for machine-readable output")).trim();
  const limits = page.slice(page.indexOf("| Daily scene log quota"), page.indexOf("The engine also has a separate per-tick")).trim();
  expect(generated).toContain("`Rate limit: dropped`");
  expect(generated.startsWith(logs + "\n\n")).toBe(true);
  expect(generated.endsWith("\n\n" + limits)).toBe(true);
});

it("should generate the committed Scene Insights metrics section from the mirror", () => {
  const page = fs.readFileSync("content/docs/creator/sdk7/debugging/scene-insights/index.md", "utf8");
  const section = page.split("## Inspect Performance Metrics\n")[1].split("## Retention and Limits")[0].trim();
  expect(updateCommsDocs(insightsSource, upstreamInsights)).toContain("\n\n" + section + "\n\n");
});

it("should flag upstream additions that would duplicate Scene Insights guidance", () => {
  const generated = updateCommsDocs(insightsSource, upstreamInsights);
  const upstream = new Set(upstreamInsights.split("\n"));
  expect(() => updateCommsDocs(insightsSource, upstreamInsights + "\n| `comms.msgs_dropped` | New wording |")).toThrow("upstream already contains");
  for (const line of generated.split("\n")) {
    if (!line || upstream.has(line)) continue;
    expect(() => updateCommsDocs(insightsSource, upstreamInsights + "\n" + line)).toThrow("upstream already contains");
  }
});

const particlesSource = "creator/sdk7/3d-essentials/particle-system.md";
const upstreamParticles = [
  "The engine enforces a per-scene particle budget and will automatically scale down emission rates across all active particle systems in the scene if the total particle count would exceed the limit. Plan your scenes accordingly:",
  [
    "- Prefer fewer, visually impactful systems over many low-impact ones.",
    "- Use `maxParticles` to cap individual systems.",
    "- Use `active` or `playbackState` to disable systems that are off-screen or out of range.",
    "- Short `lifetime` values keep the live-particle count lower than a high emission `rate` alone suggests.",
  ].join("\n"),
  "The engine caps the number of maximum particles that are rendered at any given time to 1000. If you're emitting more particles than that, you may not be seeing all of them.",
  "Also keep in mind that particles can only be seen by a player while they're standing inside your scene. Players who are looking at the scene from the outside will not see any particles until they step in.",
].join("\n\n");

it("should generate the committed particle budget section from the mirror", () => {
  const page = fs.readFileSync("content/docs/creator/sdk7/3d-essentials/particle-system/index.md", "utf8");
  const section = page.split("## Performance\n")[1].split("## Particle Lab")[0].trim();
  expect(section).toContain("currently about 5000 live particles");
  expect(section).toContain("A system with `loop: false` emits its rate for one second only");
  expect(section).toContain("A paused system (`PS_PAUSED`) still counts in full");
  expect(updateCommsDocs(particlesSource, upstreamParticles)).toBe(section);
});

it.each([
  ["creator/scene-editor/interactivity/smart-items-advanced", "## About loading levels", "## About click triggers"],
  ["creator/sdk7/architecture/composites", "## Load and unload levels", "## Related pages"],
])("should generate the committed section on levels of %s from the mirror", (page, start, end) => {
  const committed = fs.readFileSync(`content/docs/${page}/index.md`, "utf8");
  const section = committed.slice(committed.indexOf(start), committed.indexOf(end) + end.length);
  const upstream = `- **Spawn Entity**: Creates a new copy of an item in the scene.\n\n${end}`;
  expect(section).toContain("Levels are experimental");
  expect(updateCommsDocs(`${page}.md`, upstream)).toContain(section);
});
