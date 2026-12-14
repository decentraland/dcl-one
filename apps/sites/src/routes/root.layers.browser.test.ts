// @vitest-environment node
// Sites' production document states the shared cascade layer order before the first stylesheet its head links. The
// browser orders layers by their first mention, and the bundler decides which chunk a page links first: a page whose
// first linked stylesheet opened dcl.components alone would put the components under the foundations' text styles.
// This builds Sites for production (`react-router build`, into build/ as `pnpm build` does) and renders a Shop route and
// a route outside the Shop with the server build, as the server sends them, with no network. It checks where the
// statement is, not the order the chunks happen to give, so taking the statement out fails even while they agree.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";

const SITES = fileURLToPath(new URL("../..", import.meta.url));
const run = promisify(execFile);

/** The order @dcl/one-ui's stylesheets state, lowest first; it changes with them and the capture page's statement. */
const ORDER = "@layer dcl.reset, dcl.foundations, dcl.components;";

/** Renders each route with the server build and prints its status and head, by route, as JSON. A request out of the
 * process fails. */
const RENDER = `
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequestHandler } from "react-router";
globalThis.fetch = async (url) => { throw new Error("no network in this test: " + url); };
const [root, ...routes] = process.argv.slice(1);
const build = await import(pathToFileURL(path.join(root, "build", "server", "index.js")).href);
const handle = createRequestHandler(build, "production");
const heads = {};
for (const route of routes) {
  const response = await handle(new Request("http://localhost" + route));
  const html = await response.text();
  heads[route] = { status: response.status, head: html.slice(0, html.indexOf("</head>")) };
}
process.stdout.write(JSON.stringify(heads));
`;

// The build and one render of each route: well under the 10 minutes of CI's Sites browser step.
const TIMEOUT = 240_000;

let heads: Record<string, { status: number; head: string }>;
beforeAll(async () => {
  await run(process.execPath, [path.join(SITES, "node_modules", "@react-router", "dev", "bin.cjs"), "build"], { cwd: SITES, maxBuffer: 64 << 20 });
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", RENDER, SITES, "/shop/overview", "/"], { cwd: SITES, maxBuffer: 64 << 20 });
  heads = JSON.parse(stdout) as typeof heads;
}, TIMEOUT);

describe("the Sites document head", () => {
  it.each(["/shop/overview", "/"])("should state the shared layer order before the first stylesheet it links on %s", (route) => {
    const { status, head } = heads[route]!;
    // The page itself, not an error page: the Shop overview and the home render without the network.
    expect(status, route).toBe(200);
    const sheets = [...head.matchAll(/<style[^>]*>([^<]*)<\/style>|<link rel="stylesheet"[^>]*>/g)];
    // The page links stylesheets of its own, after the statement.
    expect(sheets.filter(([, inline]) => inline === undefined).length, route).toBeGreaterThan(0);
    // Exactly the three dcl.* layers in this order: adding a shared layer changes this test, the root's statement,
    // the capture page's and @dcl/one-ui's stylesheets together.
    expect(sheets[0]?.[1], route).toBe(ORDER);
  });
});
