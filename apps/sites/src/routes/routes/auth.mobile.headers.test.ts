import { describe, expect, it } from "vitest";

import { headers as callbackHeaders } from "./auth.callback";
import { headers, mobileBffFor } from "./auth.mobile";

describe("/auth/mobile's document", () => {
  it("is never cached and never framed: it signs a session for an app", () => {
    expect(headers()).toEqual({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
  });
});

describe("/auth/callback's document", () => {
  it("is never framed either: a mobile app's social sign-in confirms its handoff there", () => {
    expect(callbackHeaders()).toEqual({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
  });
});

describe("mobileBffFor", () => {
  it("uses the BFF of the Decentraland environment the host belongs to, or the configured one", () => {
    expect(mobileBffFor("decentraland.org", undefined)).toBe("https://mobile-bff.decentraland.org");
    expect(mobileBffFor("auth.decentraland.zone", "")).toBe("https://mobile-bff.decentraland.zone");
    expect(mobileBffFor("decentraland.today:443", undefined)).toBe("https://mobile-bff.decentraland.today");
    expect(mobileBffFor("dcl.dev", " https://bff.example/ ")).toBe("https://bff.example");
  });

  it("has none on any other host without configuration, so staging never reaches production's", () => {
    for (const host of ["dcl.dev", "staging.example.org", "localhost:5173", "notdecentraland.org"]) {
      expect(mobileBffFor(host, undefined)).toBeNull();
    }
  });
});
