import { afterEach, describe, expect, it, vi } from "vitest";
import { loader as android } from "../../routes/[.]well-known.assetlinks[.]json";
import { loader as apple } from "../../routes/[.]well-known.apple-app-site-association";

afterEach(() => vi.unstubAllEnvs());

describe("mobile app links", () => {
  it("publishes the Android package and signing fingerprints on the production host", async () => {
    vi.stubEnv("MOBILE_APP_LINKS_HOST", undefined);
    const response = android({ request: new Request("https://decentraland.org/.well-known/assetlinks.json") });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const [association] = await response.json();
    expect(association.target.package_name).toBe("org.decentraland.godotexplorer");
    const fingerprints = association.target.sha256_cert_fingerprints;
    expect(new Set(fingerprints).size).toBe(4);
    for (const value of fingerprints) expect(value).toMatch(/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/);
  });

  it("publishes only the two Apple link families on the configured host", async () => {
    vi.stubEnv("MOBILE_APP_LINKS_HOST", "Links.Example");
    const response = apple({ request: new Request("https://links.example/.well-known/apple-app-site-association") });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    const [detail] = (await response.json()).applinks.details;
    expect(detail.appIDs).toEqual(["8T73XM973P.org.decentraland.godotexplorer"]);
    expect(detail.components.map((rule: Record<string, string>) => rule["/"])).toEqual(["/jump*", "/mobile*"]);
  });

  it.each(["decentraland.org", "other.links.example", "links.example.invalid"])("does not delegate %s", (host) => {
    vi.stubEnv("MOBILE_APP_LINKS_HOST", "links.example");
    for (const loader of [apple, android]) {
      const response = loader({ request: new Request(`https://${host}/`) });
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});
