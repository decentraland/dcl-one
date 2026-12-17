import { RouterContextProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { action, normalizeReport } from "./internal.client-error";

function post(body: string, userAgent?: string): Request {
  return new Request("https://example.org/internal/client-error", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(userAgent ? { "User-Agent": userAgent } : {}) },
    body,
  });
}

function call(request: Request) {
  return action({ request, context: new RouterContextProvider() } as unknown as Parameters<typeof action>[0]);
}

describe("normalizeReport", () => {
  it("keeps a well-formed report with clipped fields, defaults name/ts, and drops signal-less input", () => {
    const r = normalizeReport({
      message: "  boom   happened ",
      name: "TypeError",
      correlationId: "4ef97fa3-9dcf-4630-9bc4-5f742706e87a",
      engineBuild: "22d73274c",
      source: "panic",
      stack: "x".repeat(20000),
      url: "https://example.org/marketplace",
      ua: "jsdom",
      ts: "2026-07-06T00:00:00.000Z",
    });
    expect(r).not.toBeNull();
    expect(r!.message).toBe("boom happened");
    expect(r!.name).toBe("TypeError");
    expect(r!.stack.length).toBeLessThan(20000);
    expect(r!.url).toBe("https://example.org/marketplace");
    expect(
      normalizeReport({ message: "x", url: "https://example.org/report?token=k&utm_source=x" })!.url,
    ).toBe("https://example.org/report?utm_source=x");
    expect(r!.correlationId).toBe("4ef97fa3-9dcf-4630-9bc4-5f742706e87a");
    expect(r!.engineBuild).toBe("22d73274c");
    expect(r!.source).toBe("panic");

    const bare = normalizeReport({ message: "kaboom" });
    expect(bare!.name).toBe("Error");
    expect(bare!.ts.length).toBeGreaterThan(0);

    expect(normalizeReport({ url: "https://example.org" })).toBeNull();
    expect(normalizeReport({ message: "   ", stack: "  " })).toBeNull();
    expect(normalizeReport(null)).toBeNull();
    expect(normalizeReport("nope")).toBeNull();
  });
});

describe("normalizeReport on the sign-in pages", () => {
  it("keeps only the origin and the route: no return target, OAuth state or phone app ids", () => {
    const castKey = "sk-example123";
    const urls = {
      [`https://example.org/auth/login?redirectTo=${encodeURIComponent(`/cast/s/${castKey}`)}`]: "https://example.org/auth/login",
      [`https://example.org/auth/callback?state=${encodeURIComponent(JSON.stringify({ redirectTo: `/cast/s/${castKey}`, user: "u-1" }))}#x=1`]:
        "https://example.org/auth/callback",
      "https://example.org/auth/mobile?u=user-example&s=session-example": "https://example.org/auth/mobile",
      "https://example.org/AUTH/requests/3f2b8c1e-9d4a-4b6f-8e2a-1c5d7f9a0b3e?targetConfigId=x": "https://example.org/auth/requests/:id",
      "https://example.org/auth/somewhere/new?x=1": "https://example.org/auth/*",
    };
    for (const [url, expected] of Object.entries(urls)) {
      const reported = normalizeReport({ message: "[auth] unexpected failure", url })!.url;
      expect(reported).toBe(expected);
      expect(reported).not.toContain(castKey);
    }
    // Routes decode the path: an encoded sign-in path is the sign-in page, and a path that doesn't decode keeps only the origin.
    const encoded = {
      [`https://example.org/a%75th/login?redirectTo=${encodeURIComponent(`/cast/s/${castKey}`)}`]: "https://example.org/auth/login",
      "https://example.org/%61uth/mobile?u=user-example&s=session-example": "https://example.org/auth/mobile",
      "https://example.org/auth/requests/3f2b8c1e%2D9d4a?state=x": "https://example.org/auth/requests/:id",
      "https://example.org/%61uth/pair/session-example#key=x": "https://example.org/auth/pair/:session",
      [`https://example.org/a%7_th/login?redirectTo=${encodeURIComponent(`/cast/s/${castKey}`)}`]: "https://example.org",
      "https://example.org/auth/requests/example-id/%": "https://example.org",
      [`https://example.org/c%61st/s/${castKey}/%`]: "https://example.org",
      [`https://example.org/c%61st/s/${castKey}/%ZZ?utm_source=x#t=1`]: "https://example.org",
      "https://example.org/%61uth/pair/session-example/%": "https://example.org",
      [`https://example.org/c%61st/s/${castKey}?utm_source=x`]: "https://example.org/cast/s/:key?utm_source=x",
    };
    for (const [url, expected] of Object.entries(encoded)) {
      const reported = normalizeReport({ message: "[auth] unexpected failure", url })!.url;
      expect(reported).toBe(expected);
      expect(reported).not.toContain(castKey);
    }
    // Pages outside sign-in keep what they kept before.
    expect(normalizeReport({ message: "x", url: "https://example.org/authors?utm_source=x" })!.url).toBe(
      "https://example.org/authors?utm_source=x",
    );
  });
});

describe("action (client-error ingest)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errSpy.mockRestore();
    delete process.env.SEGMENT_WRITE_KEY;
  });

  it("records a valid report with a 202 and never throws to the client", async () => {
    const res = await call(
      post(JSON.stringify({ message: "boom", name: "TypeError", stack: "at foo" })),
    );
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0][0]).toBe("[client-error]");
    const logged = JSON.parse(errSpy.mock.calls[0][1] as string);
    expect(logged.name).toBe("TypeError");
    expect(logged.message).toBe("boom");
  });

  it("drops credential parameters from the url before the log and Segment", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    process.env.SEGMENT_WRITE_KEY = "key-1";
    try {
      const res = await call(
        post(JSON.stringify({ message: "boom", url: "https://example.org/report?token=k&utm_source=x" })),
      );
      expect(res.status).toBe(202);
      const logged = JSON.parse(errSpy.mock.calls[0][1] as string);
      expect(logged.url).toBe("https://example.org/report?utm_source=x");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(JSON.parse(init.body as string).properties.url).toBe(
        "https://example.org/report?utm_source=x",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("when a bot submits a client error", () => {
    const fetchMock = vi.fn<typeof fetch>();

    beforeEach(() => {
      vi.stubGlobal("fetch", fetchMock);
      vi.stubEnv("SEGMENT_WRITE_KEY", "key-1");
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("should accept and log the error without relaying it to Segment", async () => {
      const res = await call(post(JSON.stringify({ message: "boom" }), "curl/8.6.0"));
      expect(res.status).toBe(202);
      expect(errSpy).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it("answers non-POST 405, a signal-less body 204, an oversized body 413 and bad JSON 400, recording nothing", async () => {
    const get = await action({
      request: new Request("https://example.org/internal/client-error", { method: "GET" }),
    } as unknown as Parameters<typeof action>[0]);
    expect(get.status).toBe(405);
    expect((await call(post(JSON.stringify({ url: "https://example.org" })))).status).toBe(204);
    expect((await call(post(JSON.stringify({ message: "x".repeat(20 * 1024) })))).status).toBe(413);
    expect((await call(post("{not json"))).status).toBe(400);
    expect(errSpy).not.toHaveBeenCalled();
  });
});
