// DOMAIN: what Sites sends to Sentry: which errors are its own, what an event may carry and the part of the site a path is.
import { describe, expect, it } from "vitest";

import { areaOf, isExplorerPath, isOwnError, redactSecrets, reviewSitesEvent, scrubSitesText } from "./rules";

const OWN = ["https://site.example.test"];

const uncaught = (value: string, filenames: string[], mechanism = "onerror") => ({
  message: undefined as string | undefined,
  exception: { values: [{ type: "Error", value, mechanism: { type: mechanism }, stacktrace: { frames: filenames.map((filename) => ({ filename })) } }] },
});

describe("the part of the site a path belongs to", () => {
  it.each([
    ["/", "landing"],
    ["/whats-on", "discovery"],
    ["/places/place/abc", "discovery"],
    ["/shop/item/xyz", "shop"],
    ["/marketplace/lists", "shop"],
    ["/create/collections", "create"],
    ["/creator-hub", "create"],
    ["/docs/creator/scenes", "docs"],
    ["/auth/login", "auth"],
    ["/profile/0xabc", "other"],
  ])("%s is %s", (path, area) => {
    expect(areaOf(path)).toBe(area);
  });

  it("tells the web Explorer's two documents from the site's pages, whatever the case", () => {
    expect(["/play", "/play/app.html", "/Play/", "/PLAY/app.html"].map(isExplorerPath)).toEqual([true, true, true, true]);
    expect(["/", "/player", "/playground", "/shop/play"].map(isExplorerPath)).toEqual([false, false, false, false]);
  });
});

describe("the text of an event", () => {
  it("loses credentials, e-mail addresses, queries, fragments and the keys a path carries", () => {
    const text = scrubSitesText(
      "failed https://site.example.test/shop/checkout?session=cs_123&ref=abc#access_token=xyz for jane.doe@example.com at /cast/s/KEY123 wss://h.example/r?access_token=SECRET1 sig 0x" +
        "a".repeat(130),
    );
    expect(text).toBe("failed https://site.example.test/shop/checkout for <email> at /cast/s/:key wss://h.example/r sig <signature>");
    expect(text).not.toMatch(/cs_123|abc|xyz|jane|KEY123|SECRET1/);
  });

  it("keeps a message that has nothing to hide", () => {
    expect(scrubSitesText("Cannot read properties of undefined (reading 'items')")).toBe("Cannot read properties of undefined (reading 'items')");
    expect(redactSecrets("a bearer eyJhbGciOiJIUzI1NiJ9.payload.sig")).toBe("a bearer <jwt>");
  });
});

describe("whose error it is", () => {
  const withStack = (stack: string) => Object.assign(new Error("x"), { stack });

  it("is this site's when a script of its origin appears in the stack or is named as the source", () => {
    expect(isOwnError({ kind: "onerror", error: withStack("Error: x\n    at run (https://site.example.test/assets/app-1.js:1:1)") }, OWN)).toBe(true);
    expect(isOwnError({ kind: "onerror", error: "thrown text", filename: "https://site.example.test/assets/app-1.js" }, OWN)).toBe(true);
    expect(isOwnError({ kind: "unhandledrejection", error: withStack("Error\n    at a (https://js.stripe.example.test/v3.js:1:1)\n    at b (https://site.example.test/x.js:2:2)") }, OWN)).toBe(true);
  });

  it("is not when no script of its origin is named, whatever else is", () => {
    expect(isOwnError({ kind: "onerror", error: withStack("Error\n    at a (https://js.stripe.example.test/v3.js:1:1)") }, OWN)).toBe(false);
    expect(isOwnError({ kind: "onerror", error: withStack("Error\n    at a (chrome-extension://abc/content.js:1:1)") }, OWN)).toBe(false);
    expect(isOwnError({ kind: "unhandledrejection", error: "a reason with no place" }, OWN)).toBe(false);
    expect(isOwnError({ kind: "onerror", error: null, message: "Script error." }, OWN)).toBe(false);
  });

  it("is not for an extension's script, whose origin is opaque, even when the origins hold a file's", () => {
    expect(isOwnError({ kind: "onerror", error: null, filename: "chrome-extension://abc/content.js" }, ["null"])).toBe(false);
  });

  it("is always this site's for an error a boundary caught", () => {
    expect(isOwnError({ kind: "caught", error: new Error("render") }, OWN)).toBe(true);
  });
});

describe("an event before it is sent", () => {
  it("is dropped when it is uncaught and no frame of its stack is from this site's origin", () => {
    for (const files of [["https://js.stripe.example.test/v3.js"], ["chrome-extension://abc/content.js"], ["<anonymous>"], []]) {
      expect(reviewSitesEvent(uncaught("boom", files), OWN), files.join()).toBeNull();
      expect(reviewSitesEvent(uncaught("boom", files, "onunhandledrejection"), OWN), files.join()).toBeNull();
    }
  });

  it("is kept when one frame is this site's own, even called through a script of another origin", () => {
    const event = uncaught("boom", ["https://js.stripe.example.test/v3.js", "https://site.example.test/assets/app-1.js"]);
    expect(reviewSitesEvent(event, OWN)).not.toBeNull();
    // the script's own origin counts too, for assets served from a CDN
    expect(reviewSitesEvent(uncaught("boom", ["https://cdn.example.test/a.js"]), [...OWN, "https://cdn.example.test"])).not.toBeNull();
  });

  it("is kept when a boundary caught it, whatever its stack names", () => {
    expect(reviewSitesEvent(uncaught("render failed", [], "react.error_boundary"), OWN)).not.toBeNull();
    expect(reviewSitesEvent(uncaught("server error", ["https://elsewhere.example.test/x.js"], "react.error_boundary"), OWN)).not.toBeNull();
  });

  it("loses the server name, the request, the user, the query of a file and every extra credential", () => {
    const event = {
      ...uncaught("see https://site.example.test/shop?token=T0KEN", ["https://site.example.test/shop/cart?session=cs_1#frag"]),
      server_name: "a-machine",
      request: { url: "https://site.example.test/shop/cart?session=cs_1" },
      user: { id: "u" },
      extra: { component_stack: "in Cart (at https://site.example.test/a?b=c)", count: 3 },
    };
    const sent = reviewSitesEvent(event, OWN)!;
    expect(sent.exception?.values?.[0]?.stacktrace?.frames?.[0]?.filename).toBe("https://site.example.test/shop/cart");
    expect(JSON.stringify(sent)).not.toMatch(/a-machine|cs_1|T0KEN|frag|"user"|"request"|a\?b=c/);
    expect(sent.extra).toEqual({ component_stack: "in Cart (at https://site.example.test/a)", count: 3 });
    // the event that came in is left as it was
    expect(event.request.url).toContain("cs_1");
  });
});
