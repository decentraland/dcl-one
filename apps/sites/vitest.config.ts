import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import durations from "./vitest-durations.json" with { type: "json" };
import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

// Median test seconds in three Linux runs for files taking at least four seconds.
// A fresh environment and imports cost time even for files without recorded timings.
const seconds: Record<string, number> = durations;

class SitesSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    if (shard?.count !== 2 || files.some((file) => file.project.name !== "sites")) {
      return super.shard(files);
    }

    // Workers must agree even when discovery order and local caches differ.
    const entries = files.map((file) => {
      const path = relative(root, file.moduleId).replaceAll("\\", "/");
      return { file, path, cost: 1 + (seconds[path] ?? (path.endsWith(".tsx") ? 1 : 0)) };
    });
    entries.sort((a, b) => b.cost - a.cost || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const loads = [0, 0];
    const selected: TestSpecification[] = [];
    for (const { file, cost } of entries) {
      const owner = loads[0] <= loads[1] ? 0 : 1;
      loads[owner] += cost;
      if (owner + 1 === shard.index) selected.push(file);
    }
    return selected;
  }
}

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      css: { include: [/\/shop\/.*\.css(?:\?.*)?$/, /\/ParcelAtlas\/InteractiveParcelMap\.module\.css(?:\?.*)?$/] },
      exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**"],
      // three loads as its ES build, so a test's vi.mock("three") can spread the real module (avatar preview tests).
      server: { deps: { inline: [/\/node_modules\/three\//] } },
      sequence: { sequencer: SitesSequencer },
      projects: [
        {
          extends: true,
          test: {
            name: "sites",
            exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**", "src/**/*.browser.test.ts"],
          },
        },
        {
          // Tests that drive Chrome or Chromium over the DevTools protocol. `pnpm test` leaves them out;
          // `pnpm test:browser` runs them, with BROWSER_PATH or CHROME_PATH naming the browser when it is not
          // in a usual place.
          extends: true,
          test: {
            name: "sites-browser",
            include: ["src/**/*.browser.test.ts"],
            environment: "node",
          },
        },
      ],
    },
  }),
);
