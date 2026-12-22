import { fileURLToPath } from "node:url";
import { flatRoutes } from "@react-router/fs-routes";
import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sessionMiddleware } from "@/core/lib/telemetry/session";

import { loader, middleware } from "./robots[.]txt";

const request = new Request("https://sites.example/robots.txt");

describe("when a crawler requests /robots.txt", () => {
  beforeEach(() => { vi.stubEnv("PUBLIC_CATALYST_URL", "https://sites.example"); });
  afterEach(() => vi.unstubAllEnvs());

  it("should allow every path as plain text", async () => {
    const response = loader({ request });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(await response.text()).toContain("User-agent: *\nAllow: /\n");
  });

  it.each([
    ["https://sites.example", "public, max-age=3600"],
    ["", "private, no-store"],
  ])("should carry no session cookie with public base %s", async (base, expected) => {
    vi.stubEnv("PUBLIC_CATALYST_URL", base);
    const args = { request, context: new RouterContextProvider() } as unknown as Parameters<typeof sessionMiddleware>[0];
    const response = (await sessionMiddleware(args, async () =>
      (await middleware[0]!(args, async () => loader({ request }))) as Response,
    )) as Response;
    expect(response.headers.get("Cache-Control")).toBe(expected);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("should advertise the sitemap index", async () => {
    expect(await loader({ request }).text()).toContain("Sitemap: https://sites.example/sitemap.xml");
  });
});

describe("when the route table is built from the route files", () => {
  it("should serve this file at /robots.txt", async () => {
    (
      globalThis as { __reactRouterAppDirectory?: string }
    ).__reactRouterAppDirectory = fileURLToPath(new URL("..", import.meta.url));
    const tree = (await flatRoutes({
      ignoredRouteFiles: ["**/*.test.*", "**/*.spec.*", "**/*.module.css"],
    })) as { path?: string; file: string }[];

    expect(
      tree
        .filter((entry) => entry.path === "robots.txt")
        .map((entry) => entry.file),
    ).toEqual(["routes/robots[.]txt.ts"]);
  });
});
