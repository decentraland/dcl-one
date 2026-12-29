import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

// The Development unit step can reuse processes for a subset of tests.
// Vitest still creates a fresh VM context per file. Tests that replace jsdom
// globals or use native streams need the default fork environment.
function vmUnitFiles() {
  if (process.env.CI_SITES_VM !== "1") return [];
  const roots = [
    "src/features/{creators,download,events,home,places,profile,social}",
    "src/data/lib/{blog,creators,docs}",
  ];
  const patterns = roots.map((root) => `${root}/**/*.test.{ts,tsx}`);
  return globSync(patterns, { cwd: import.meta.dirname }).filter((file) => {
    // Use the same literal paths for include and exclude, never glob metacharacters.
    if (!/^[\w./-]+$/.test(file) || file.endsWith(".browser.test.ts")) return false;
    if (/auth|sign|login|pay|checkout|wallet|purchase|credit|account|transfer|session|permission|security/i.test(file)) return false;
    const source = readFileSync(resolve(import.meta.dirname, file), "utf8");
    return !/stubGlobal|defineProperty|ReadableStream|globalThis|process\.env/.test(source);
  });
}

const vmFiles = vmUnitFiles();
const unitSetup = ["./test/unit/email-account-copy.ts"];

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
            setupFiles: unitSetup,
            exclude: ["**/node_modules/**", "**/dist/**", "test/e2e/**", "src/**/*.browser.test.ts", ...vmFiles],
          },
        },
        ...(vmFiles.length ? [{
          extends: true as const,
          test: {
            name: "sites-vm",
            setupFiles: unitSetup,
            include: vmFiles,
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
