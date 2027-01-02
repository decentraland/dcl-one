// The *.browser.test files drive Chrome or Chromium over the DevTools protocol, on a page that Vite serves from an
// entry beside the test: jsdom has no top layer, no focus return and no input that reaches the browser as input.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, loadConfigFromFile, type ViteDevServer } from "vite";
import { findBrowser, openSession } from "../../../../../../library/ui/figma/review/scripts/capture-browser.mjs";

export type Point = { x: number; y: number };

export const BROWSERS = [
  process.env.BROWSER_PATH,
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/opt/homebrew/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/run/current-system/sw/bin/chromium",
];
type PageOptions = {
  /** The folder Vite serves the entry from: Sites unless another package runs the test. */
  root?: string;
  /** Serve fixture assets directly when they are normally copied by the app build. */
  publicDir?: string;
  /** The Vitest config whose aliases `aliases` applies: Sites' unless `root` names another package. */
  config?: string;
  /** Resolve the aliases of `config` (@shop and the like), as that Vitest config does. */
  aliases?: boolean;
  /** One copy of these packages, also for code under library/, which has no node_modules. */
  dedupe?: string[];
  /** Bundled before the page loads: a dependency found on the first load would reload the page under the test. */
  prebundle?: string[];
};

/**
 * The page of `entry` (a path under `root`, such as `/src/features/shop/discovery/components/assetCard.browser.tsx` in Sites) in a 1024x768
 * browser window. Give `open` to beforeAll and `close` to afterAll.
 */
export function browserPage(
  entry: string,
  {
    root = fileURLToPath(new URL("../../../..", import.meta.url)),
    config = fileURLToPath(new URL("../../../../vitest.config.ts", import.meta.url)),
    publicDir,
    aliases = false,
    dedupe = [],
    prebundle = [],
  }: PageOptions = {},
) {
  let cacheDir: string | undefined;
  let server: ViteDevServer | undefined;
  let session: Awaited<ReturnType<typeof openSession>> | undefined;

  async function evaluate<T>(expression: string): Promise<T> {
    const result = (await session!.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  return {
    evaluate,
    get runtimeErrors() {
      return session!.runtimeErrors;
    },
    send: (method: string, params?: Record<string, unknown>) => session!.send(method, params),
    /**
     * Loads the page anew, at `hash` (`#closed`) when given, and waits for it. A reload from inside the page can start
     * after its command was answered, and then ends the next command.
     */
    async load(hash = "") {
      // From the page itself, a URL that differs only in its hash loads nothing.
      if (hash) await session!.navigate("about:blank");
      await session!.navigate(server!.resolvedUrls!.local[0]! + hash);
    },
    /** Waits until the expression is true in the page, then for two more frames. */
    until: (expression: string) => evaluate(
      `(async()=>{for(let n=0;n<100&&!(${expression});n++)await new Promise(r=>setTimeout(r,50));if(!(${expression}))throw new Error(${JSON.stringify(expression)});` +
      `for(let n=0;n<2;n++)await new Promise(r=>requestAnimationFrame(r))})()`,
    ),
    center: (selector: string) => evaluate<Point>(
      `(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
    ),
    async press(point: Point) {
      await session!.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await session!.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...point });
      await session!.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...point });
    },
    async open() {
      const host = aliases
        ? await loadConfigFromFile({ command: "serve", mode: "development" }, config)
        : null;
      // Each fixture starts a Vite server and can prebundle a different dependency set.
      cacheDir = await mkdtemp(join(tmpdir(), "sites-browser-vite-"));
      server = await createServer({
        cacheDir,
        configFile: false,
        root,
        publicDir,
        appType: "custom",
        logLevel: "error",
        // Shared libraries also need the host's scoped Noble resolver. Global
        // dedupe would override the versions used by third-party dependencies.
        plugins: host?.config.plugins?.filter(plugin => plugin && "name" in plugin && plugin.name === "library-noble"),
        resolve: { alias: host?.config.resolve?.alias, dedupe: ["react", "react-dom", ...dedupe] },
        optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-dev-runtime", ...prebundle] },
        server: {
          host: "127.0.0.1",
          port: 0,
          // Each fixture gets a new server. A test never edits the modules it serves.
          watch: null,
          hmr: false,
          fs: host?.config.server?.fs,
          // Each fixture gets a fresh Chrome profile and reuses module bytes across documents.
          // Rerun the test file after an edit to start a fresh fixture.
          headers: { "Cache-Control": "private, max-age=3600" },
        },
      });
      server.middlewares.use(async (request, response, next) => {
        if (request.url !== "/") return next();
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("Content-Type", "text/html");
        response.end(await server!.transformIndexHtml("/", `<!doctype html><div id="root"></div><script type="module" src="${entry}"></script>`));
      });
      // Vite frees the port it found before it listens on it, so another server can take it.
      for (let tries = 1; ; tries++) {
        try {
          await server.listen();
          break;
        } catch (error) {
          if (tries === 3 || !/already in use/.test(String(error))) throw error;
        }
      }
      session = await openSession(await findBrowser());
      await session.send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    },
    async close() {
      try {
        await session?.close();
      } finally {
        try {
          await server?.close();
        } finally {
          if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
        }
      }
    },
  };
}
