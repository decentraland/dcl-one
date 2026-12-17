import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assemble, COMPATIBILITY_DATE, DEFAULT_WORKER, wranglerConfig } from "./assemble.mts";
import { previewData } from "./data.mts";

function app(): { dir: string; write: (rel: string, body?: string | Buffer) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sites-preview-app-"));
  const write = (rel: string, body: string | Buffer = "x") => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  write("build/client/assets/app.js");
  write("build/client/favicon.ico");
  write("build/preview-worker/_worker.js", "export default {};");
  return { dir, write };
}

describe("previewData", () => {
  it("uses the Pulse host and dedicated ABGen base for the default dcl.dev backend", () => {
    const { dir, write } = app();
    write("src/routes/routes/index.ts");
    write("public/favicon.ico");
    write("content/docs/manifest.json", "{}");
    const data = previewData(dir);
    expect(data.pulseServer).toBe("dcl-one-poc-rt.decentraland.zone");
    expect(data.abgenCdn).toBe("https://abgen-cdn.decentraland.org/dcl-dev");
  });

  it("lists the client files, the site's /api routes and the docs text without its media", () => {
    const { dir, write } = app();
    write("src/routes/routes/api.site-thing.ts");
    write("public/assets/event-default.webp");
    write("content/docs/manifest.json", "{}");
    write("content/docs/creator/page.md", "# Page");
    write("content/docs/creator/image.png");
    const data = previewData(dir, "https://backend.example");
    expect(data.backend).toBe("https://backend.example");
    expect(data.pulseServer).toBe("");
    expect(data.abgenCdn).toBe("");
    expect(data.files).toEqual(["/assets/app.js", "/favicon.ico"]);
    expect(data.copied).toEqual(["/assets/event-default.webp"]);
    expect(data.apiRoutes).toEqual(["/api/site-thing"]);
    expect(data.docs).toEqual({ "creator/page.md": "# Page", "manifest.json": "{}" });
    expect(data.nodePrefixes).toContain("/api/");
  });
});

describe("assemble", () => {
  it("writes the client files, the worker beside them and the Wrangler configuration", () => {
    const { dir } = app();
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sites-preview-out-")), "output");
    assemble(dir, out, "a-worker");
    expect(fs.readFileSync(path.join(out, "client/assets/app.js"), "utf8")).toBe("x");
    expect(fs.existsSync(path.join(out, "client/_worker.js"))).toBe(false);
    expect(fs.readFileSync(path.join(out, "worker.js"), "utf8")).toBe("export default {};");
    const config = fs.readFileSync(path.join(out, "wrangler.toml"), "utf8");
    expect(config).toContain('name = "a-worker"');
    expect(config).toContain('main = "worker.js"');
    expect(config).toContain(`compatibility_date = "${COMPATIBILITY_DATE}"`);
    expect(config).toContain('compatibility_flags = ["nodejs_compat"]');
    expect(config).toContain('directory = "client"');
    expect(config).toContain('run_worker_first = ["/errors/*", "/assets/avatar-preview/*"]');
    expect(config).toContain("[previews]");
  });

  it("keeps generated bundles immutable and revalidates files copied from public assets", () => {
    const { dir, write } = app();
    write("public/assets/icons/logo.svg");
    write("build/client/assets/icons/logo.svg");
    const out = path.join(dir, "output");
    assemble(dir, out);
    expect(fs.readFileSync(path.join(out, "client/_headers"), "utf8")).toBe(
      "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n/assets/icons/logo.svg\n  ! Cache-Control\n  Cache-Control: public, max-age=0, must-revalidate\n",
    );
  });

  it("rejects public asset names that would make an invalid rule", () => {
    const { dir, write } = app();
    write("public/assets/bad rule.svg");
    write("build/client/assets/bad rule.svg");
    expect(() => assemble(dir, path.join(dir, "output"))).toThrow("Invalid preview cache rule");
  });

  it("stops before Cloudflare can drop a copied file's cache exception", () => {
    const { dir, write } = app();
    for (let index = 0; index < 100; index++) {
      write(`public/assets/${index}.svg`);
      write(`build/client/assets/${index}.svg`);
    }
    expect(() => assemble(dir, path.join(dir, "output"))).toThrow("100 header rules");
  });

  it("refuses a client file over Cloudflare's size limit", () => {
    const { dir, write } = app();
    write("build/client/assets/video.mp4", Buffer.alloc(25 * 1024 * 1024 + 1));
    expect(() => assemble(dir, path.join(os.tmpdir(), `sites-preview-large-${process.pid}`))).toThrow("assets/video.mp4 is over");
  });
});

describe("wranglerConfig", () => {
  it("matches the configuration the upload job writes, which takes none from the build", () => {
    const workflow = fs.readFileSync(new URL("../../../../.github/workflows/sites-preview.yml", import.meta.url), "utf8");
    const written = workflow.match(/cat > wrangler\.toml <<EOF\n([\s\S]*?)\n\s*EOF\n/)?.[1];
    expect(written).toBeDefined();
    const config = written!
      .split("\n")
      .map((line) => line.replace(/^ {10}/, ""))
      .join("\n")
      .replace("$WORKER", DEFAULT_WORKER);
    expect(`${config}\n`).toBe(wranglerConfig(DEFAULT_WORKER));
  });
});
