import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      css: { include: [/\/shop\/.*\.css(?:\?.*)?$/, /\/ParcelAtlas\/InteractiveParcelMap\.module\.css(?:\?.*)?$/] },
      exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**"],
      // three loads as its ES build, so a test's vi.mock("three") can spread the real module (avatar preview tests).
      server: { deps: { inline: [/\/node_modules\/three\//] } },
      projects: [
        {
          extends: true,
          test: {
            name: "sites",
            exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**", "src/**/*.browser.test.ts"],
          },
        },
        {
          // Browser tests (Chrome or Chromium over DevTools): `pnpm test` leaves them out; `pnpm test:browser` runs them,
          // with BROWSER_PATH or CHROME_PATH naming the browser.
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
