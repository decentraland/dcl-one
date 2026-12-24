// Checks a running website preview: a page, the docs, a client file and a path of the node.
// Usage: node scripts/preview/smoke.mts <preview url>; it waits up to two minutes for the preview to answer.
const base = (process.argv[2] ?? "").replace(/\/$/, "");
if (!base) {
  console.error("Usage: node scripts/preview/smoke.mts <preview url>");
  process.exit(1);
}

async function ready(): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await fetch(`${base}/favicon.ico`, { signal: AbortSignal.timeout(5000) });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw new Error(`${base} did not answer`);
}

async function get(path: string, type: string): Promise<{ body: string; response: Response }> {
  const response = await fetch(`${base}${path}`, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`${path}: ${response.status} ${body.slice(0, 300)}`);
  if (!response.headers.get("content-type")?.includes(type)) throw new Error(`${path}: ${response.headers.get("content-type")}, not ${type}`);
  console.log(`200 ${path}`);
  return { body, response };
}

await ready();
const home = await get("/", "text/html");
await get("/docs/", "text/html");
await get("/docs/manifest.json", "application/json");
const script = /\/assets\/entry\.client-[^"']+\.js/.exec(home.body)?.[0];
const style = /\/assets\/root-[^"']+\.css/.exec(home.body)?.[0];
if (!script || !style) throw new Error("The home page must name a client entry and root stylesheet");
const [entry, css, copied] = await Promise.all([
  get(script, "javascript"),
  get(style, "text/css"),
  get("/assets/event-default.webp", "image/webp"),
]);
for (const { response } of [entry, css]) {
  if (!response.headers.get("cache-control")?.includes("immutable")) throw new Error(`${response.url} is not immutable`);
}
const cache = copied.response.headers.get("cache-control");
if (!cache?.includes("max-age=0") || cache.includes("immutable")) throw new Error(`Copied assets must revalidate, got ${cache}`);
const missing = await fetch(`${base}/assets/missing-preview-file.js`, { signal: AbortSignal.timeout(60_000) });
await missing.body?.cancel();
if (missing.status !== 404 || missing.headers.get("cache-control")?.includes("immutable")) {
  throw new Error(`Expected a non-immutable 404 for a missing bundle, got ${missing.status} ${missing.headers.get("cache-control")}`);
}
await get("/about", "application/json");
