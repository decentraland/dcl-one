import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

vi.mock("../shop/host", () => ({ default: () => null }));

const sharedSites = new URL("../../../../../library/ui/apps/sites/", import.meta.url);
const fonts = fileURLToPath(new URL("assets/fonts/", sharedSites));
const INTER_CSS = fileURLToPath(new URL("inter.css", sharedSites));

it("links the Shop install manifest", async () => {
  const { links } = await import("./shop");
  expect(links().filter((link) => link.rel === "manifest")).toEqual([{ rel: "manifest", href: "/shop/site.webmanifest" }]);
});

describe("the Shop's Inter", () => {
  it("preloads a font file that ships, and the one the Shop's Latin text is set in", async () => {
    const { links } = await import("./shop");
    const hrefs = links().filter((link) => link.rel === "preload" && link.as === "font").map((link) => link.href);
    expect(hrefs).toEqual(["/fonts/Inter-v20-latin.woff2"]);
    for (const href of hrefs) expect(existsSync(`${fonts}${href.slice("/fonts/".length)}`)).toBe(true);
  });

  it("declares every face it names from a file that ships, once per weight as Google Fonts does", () => {
    const css = readFileSync(INTER_CSS, "utf8");
    const faces = (css.match(/@font-face\s*\{[^}]+\}/g) ?? []).map((rule) => ({
      family: rule.match(/font-family:\s*['"]?([^'";]+)['"]?;/)?.[1],
      src: rule.match(/src:\s*url\(['"]?([^'")]+)['"]?\)/)?.[1],
      weight: rule.match(/font-weight:\s*([^;]+);/)?.[1],
    }));
    const files = new Set(faces.map(({ src }) => src));
    expect(files.size).toBe(7);
    for (const { family, src } of faces) {
      expect(family).toBe("Inter");
      expect(src).toMatch(/^\/fonts\//);
      expect(existsSync(`${fonts}${src!.slice("/fonts/".length)}`)).toBe(true);
    }
    for (const file of files) {
      const weights = faces.filter(({ src }) => src === file).map(({ weight }) => weight);
      expect(weights.sort()).toEqual(["400", "500", "600", "700"]);
    }
  });
});
