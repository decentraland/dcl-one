import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

// Keep DOM, process and native runtime tests in dedicated processes. Each
// remaining Node file gets a fresh VM context in a recyclable fork in CI.
function reusableNodeTests() {
  if (process.env.SITES_NODE_POOL !== "1") return [];
  const cwd = import.meta.dirname;
  return globSync("src/{data/lib,routes/lib,routes/routes}/**/*.test.ts", { cwd }).filter((file) => {
    if (!/^[\w./-]+$/.test(file) || /auth|login|shop|payment|wallet|thirdweb|trade|sign-in|market|\.browser\./i.test(file)) return false;
    const source = readFileSync(join(cwd, file), "utf8");
    return !/vitest-environment|node:|\b(?:TZ|jsdom|useFakeTimers|window|document|process|globalThis)\b/.test(source);
  });
}

const nodeTests = reusableNodeTests();
const setupFiles = ["./test/unit/email-account-copy.ts"];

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
            setupFiles,
            exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**", "src/**/*.browser.test.ts", ...nodeTests],
          },
        },
        ...(nodeTests.length ? [{
          extends: true as const,
          test: {
            name: "sites-node",
            setupFiles,
            include: nodeTests,
            pool: "vmForks" as const,
            vmMemoryLimit: "512MB",
          },
        }] : []),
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
