import { describe, expect, it } from "vitest";

import { loader } from "./blog.sign-in";

describe("the Blog sign-in link", () => {
  it.each([
    [null, "/blog"],
    ["/blog/announcements/post?from=feed&tag=a&tag=b#news", "/blog/announcements/post?from=feed&tag=a&tag=b#news"],
    ["/announcements/post", "/blog/announcements/post"],
    ["https://sites.example/blog/search?q=worlds", "/blog/search?q=worlds"],
    ["https://elsewhere.example/blog/post", "/blog"],
    ["//elsewhere.example", "/blog"],
    ["/blog/sign-in/?again=true", "/blog"],
    ["/sign-in", "/blog"],
    ["/blog/%73ign-in", "/blog"],
    ["/blog/%", "/blog"],
  ])("should open local Auth and return from %s to %s", (input, expected) => {
    const url = new URL("https://sites.example/blog/sign-in");
    if (input !== null) url.searchParams.set("redirectTo", input);
    const result = loader({ request: new Request(url) });
    expect(result.status).toBe(302);
    expect(result.headers.get("Location")).toBe(`/auth/login?redirectTo=${encodeURIComponent(expected)}`);
    expect(result.headers.get("Cache-Control")).toContain("no-store");
  });
});
