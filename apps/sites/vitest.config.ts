import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

export default mergeConfig(
  {
    ...viteConfig,
    // Vitest reruns tests on edits. Skip the browser Fast Refresh transform
    // but keep React Router's virtual modules, including its HMR runtime.
    plugins: viteConfig.plugins?.flat().filter(
      (plugin) => !(plugin && typeof plugin === "object" && "name" in plugin && plugin.name === "react-router:react-refresh-babel"),
    ),
  },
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
            setupFiles: ["./test/unit/email-account-copy.ts", "../../library/ui/apps/shop/checkout/attempts-setup.ts"],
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
