import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loader as robots } from "./shop_.robots[.]txt";
import { loader as sitemap } from "./shop_.sitemap[.]xml";

afterEach(() => vi.unstubAllEnvs());

describe("Shop discovery documents", () => {
  it.each([
    ["", "https://shop.example"],
    ["https://public.example/", "https://public.example"],
  ])("should advertise only canonical pages with PUBLIC_CATALYST_URL=%s", async (base, origin) => {
    vi.stubEnv("PUBLIC_CATALYST_URL", base);
    const request = new Request("https://shop.example/shop/sitemap.xml?ignored=true");
    const rules = robots({ request });
    expect(rules.headers.get("Content-Type")).toContain("text/plain");
    expect(await rules.text()).toContain(`Sitemap: ${origin}/shop/sitemap.xml\n`);
    const map = sitemap({ request });
    expect(map.headers.get("Content-Type")).toContain("application/xml");
    const urls = [...(await map.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
    expect(urls).toEqual([`${origin}/shop/overview`, `${origin}/shop/items`]);
  });

  it("should launch inside Shop and serve every declared icon locally", () => {
    const root = new URL("../../../public/", import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL("shop/site.webmanifest", root), "utf8"));
    expect(manifest.scope).toBe("/shop/");
    expect(manifest.start_url).toBe("/shop/overview");
    expect(manifest.icons.length).toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      expect(icon.src).toMatch(/^\/shop\//);
      expect(readFileSync(new URL(icon.src.slice(1), root)).length).toBeGreaterThan(0);
    }
  });
});
