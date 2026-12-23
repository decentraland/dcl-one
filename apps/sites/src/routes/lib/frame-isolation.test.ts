import { describe, expect, it } from "vitest";

import { applyDefaultFraming, applyFrameIsolation } from "./frame-isolation";

const headersFor = (fetchHeaders: Record<string, string>) => {
  const headers = new Headers();
  applyFrameIsolation(new Request("https://site.test/create", { headers: fetchHeaders }), headers);
  return headers;
};

describe("applyFrameIsolation", () => {
  it("gives a same-origin framed document COEP so the Explorer's isolated /play can show it", () => {
    const headers = headersFor({ "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" });
    expect(headers.get("cross-origin-embedder-policy")).toBe("credentialless");
    expect(headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Site");
  });

  it("leaves top-level pages and cross-site frames alone, varying the cache either way", () => {
    const requests: Record<string, string>[] = [
      { "sec-fetch-dest": "document", "sec-fetch-site": "same-origin" },
      { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" },
      {},
    ];
    for (const fetchHeaders of requests) {
      const headers = headersFor(fetchHeaders);
      expect(headers.get("cross-origin-embedder-policy")).toBeNull();
      expect(headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Site");
    }
  });
});

describe("applyDefaultFraming", () => {
  const framed = (path: string, own: Record<string, string> = {}) => {
    const headers = new Headers(own);
    applyDefaultFraming(new Request(`https://site.test${path}`), headers);
    return [headers.get("content-security-policy"), headers.get("x-frame-options")];
  };

  it("lets only this origin frame a page that names no rule", () => {
    for (const path of ["/", "/shop", "/create", "/docs/x", "/account"]) {
      expect(framed(path), path).toEqual(["frame-ancestors 'self'", "SAMEORIGIN"]);
    }
  });

  it("keeps a route's own rule, stricter or not", () => {
    expect(framed("/auth/requests/x", { "Content-Security-Policy": "frame-ancestors 'none'", "X-Frame-Options": "DENY" }))
      .toEqual(["frame-ancestors 'none'", "DENY"]);
    expect(framed("/x", { "X-Frame-Options": "DENY" })).toEqual([null, "DENY"]);
  });

  it("adds the rule beside a route's policy that names no frame-ancestors", () => {
    expect(framed("/x", { "Content-Security-Policy": "img-src 'self'" }))
      .toEqual(["img-src 'self', frame-ancestors 'self'", "SAMEORIGIN"]);
  });

  it("leaves the CMS draft preview frameable", () => {
    for (const path of ["/blog/preview", "/blog/preview/", "/Blog/Preview"]) expect(framed(path), path).toEqual([null, null]);
    expect(framed("/blog/preview-not")).toEqual(["frame-ancestors 'self'", "SAMEORIGIN"]);
  });
});
