// @vitest-environment jsdom
// DOMAIN: Sites' page errors to Sentry through the real browser SDK on a fake fetch, beside the Explorer's reporter on the same page.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installErrorReports } from "@explorer-core/lib/errorReportsHost";

import { installSitesErrorReports, reportCaughtError, setErrorReportContext } from "./index";

const { send, created } = vi.hoisted(() => ({
  send: vi.fn(async (_url: string, _init: { body: string }) => ({ status: 200, headers: { get: () => null } })),
  created: { count: 0 },
}));

// the SDK of both reporters sends through the fake fetch
vi.mock("@explorer-core/lib/errorReportsSdk", async (original) => {
  const real = await original<typeof import("@explorer-core/lib/errorReportsSdk")>();
  return {
    ...real,
    browserSdk: real.createBrowserSdk(send as unknown as typeof fetch),
    createBrowserSdk: () => {
      created.count += 1;
      return real.createBrowserSdk(send as unknown as typeof fetch);
    },
  };
});

const SITES_DSN = "https://sitespublickey@o0.ingest.example.test/9";
const EXPLORER_DSN = "https://explorerpublickey@o0.ingest.example.test/2";
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

type Options = { pathname?: string; dsn?: string; userAgent?: string; webdriver?: boolean };

/** A window of its own, whose path a test moves, as a client navigation does. */
function pageWindow({ pathname = "/shop/item/abc", dsn = SITES_DSN, userAgent = BROWSER, webdriver = false }: Options = {}) {
  const publicConfig = { SITES_SENTRY_DSN: dsn, commitHash: "0123456789abcdef0123456789abcdef01234567" };
  return Object.assign(new EventTarget(), {
    location: { pathname, origin: "https://site.example.test", href: `https://site.example.test${pathname}?session=cs_1` },
    navigator: { userAgent, webdriver },
    __DCL_PUBLIC__: publicConfig,
  }) as unknown as Window & { location: { pathname: string } };
}

const OWN_FRAME = "https://site.example.test/assets/app-1.js";

function throwOn(win: Window, message: string, file = OWN_FRAME): Error {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at run (${file}:1:1)`;
  win.dispatchEvent(Object.assign(new Event("error"), { error, message, filename: file, lineno: 1, colno: 1 }));
  return error;
}

type Sent = { url: string; type: string; payload: Record<string, any> };

/** Every item the fake fetch was given, its project read off the url. */
const sent = (): Sent[] =>
  send.mock.calls.flatMap(([url, init]) => {
    const [, ...lines] = init.body.split("\n").map((line) => JSON.parse(line) as Record<string, any>);
    const items: Sent[] = [];
    for (let i = 0; i + 1 < lines.length; i += 2) items.push({ url, type: lines[i].type, payload: lines[i + 1] });
    return items;
  });
const events = (): Sent[] => sent().filter((item) => item.type === "event");
const project = (item: Sent): string => /\/api\/(\d+)\//.exec(item.url)![1]!;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40));

beforeEach(() => {
  send.mockClear();
  created.count = 0;
  setErrorReportContext({});
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Sites page errors to Sentry", () => {
  it("is inert with no DSN: the SDK is not loaded and nothing is sent", async () => {
    const win = pageWindow({ dsn: "" });
    installSitesErrorReports(win);
    throwOn(win, "boom on the shop");
    await settle();
    expect(created.count).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends an uncaught error of the page, tagged by route, area, session, wallet, release and environment, and nothing else", async () => {
    const win = pageWindow();
    installSitesErrorReports(win);
    setErrorReportContext({ route: "routes/shop.item.$id", sid: "sid-1", wallet: "0xabc" });
    throwOn(win, "Cannot pay https://site.example.test/shop/checkout?session=cs_9&ref=r1 for jane.doe@example.com");
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    await settle();
    // no session, client report or other envelope item leaves with nothing wrong
    expect(sent().map((item) => item.type)).toEqual(["event"]);
    const [item] = events();
    expect(project(item!)).toBe("9");
    const event = item!.payload;
    expect(event).toMatchObject({
      release: "sites-012345678",
      environment: "dev",
      level: "error",
      tags: { route: "routes/shop.item.$id", area: "shop", session_id: "sid-1", wallet: "0xabc" },
    });
    expect(event.exception.values[0]).toMatchObject({ mechanism: { type: "onerror", handled: false } });
    expect(event.exception.values[0].value).toBe("Cannot pay https://site.example.test/shop/checkout for <email>");
    expect(event.breadcrumbs ?? []).toEqual([]);
    const body = JSON.stringify(event);
    for (const never of ['"request"', '"user"', '"server_name"', "cs_9", "cs_1", "r1", "jane.doe", "?session", "/shop/item/abc"]) expect(body, never).not.toContain(never);
  });

  it("sends no wallet from the sign-in pages or while a sign-out is under way", async () => {
    const win = pageWindow({ pathname: "/auth/login" });
    installSitesErrorReports(win);
    setErrorReportContext({ route: "routes/auth.login", wallet: "0xabc" });
    throwOn(win, "login broke");
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    expect(events()[0]!.payload.tags).toEqual({ route: "routes/auth.login", area: "auth" });
  });

  it("reports an unhandled rejection and an error a boundary caught, with the flow of a creators failure as a tag", async () => {
    const win = pageWindow({ pathname: "/create/collections" });
    vi.stubGlobal("window", win);
    installSitesErrorReports(win);
    const rejection = new Error("rejected without a catch");
    rejection.stack = `Error: rejected\n    at load (${OWN_FRAME}:2:2)`;
    win.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: rejection }));
    reportCaughtError(new Error("render failed"), { flow: "render", extras: { component_stack: "in Collections" } });
    await vi.waitFor(() => expect(events()).toHaveLength(2));
    const [first, second] = events().map((item) => item.payload);
    expect(first!.exception.values[0].mechanism).toMatchObject({ type: "onunhandledrejection", handled: false });
    expect(second!.exception.values[0].mechanism).toMatchObject({ type: "react.error_boundary", handled: true });
    expect(second).toMatchObject({ tags: { area: "create", flow: "render" }, extra: { component_stack: "in Collections" } });
  });

  it("sends nothing for what is not a failure of the page", async () => {
    const win = pageWindow();
    vi.stubGlobal("window", win);
    installSitesErrorReports(win);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // a script of another origin (a payment form, a wallet, analytics), and an extension's
    throwOn(win, "third party", "https://js.stripe.example.test/v3/app.js");
    throwOn(win, "extension", "chrome-extension://abc/content.js");
    // a cross-origin script that tells nothing
    win.dispatchEvent(Object.assign(new Event("error"), { error: null, message: "Script error.", filename: "", lineno: 0, colno: 0 }));
    // a route's own response, a 404 or a refusal, and an aborted request
    reportCaughtError({ status: 404, statusText: "Not Found", internal: false, data: "" });
    reportCaughtError(Object.assign(new Error("aborted"), { name: "AbortError" }));
    // logging is not reporting
    console.error("a handled failure", new Error("handled"));
    await settle();
    expect(created.count).toBe(0);
    expect(send).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("sends a repeat of one error once", async () => {
    const win = pageWindow();
    installSitesErrorReports(win);
    for (let i = 0; i < 5; i++) throwOn(win, "same again");
    throwOn(win, "another");
    await vi.waitFor(() => expect(events()).toHaveLength(2));
    await settle();
    expect(events().map((item) => item.payload.exception.values[0].value)).toEqual(["same again", "another"]);
  });

  it("stays quiet in a robot or a driven browser", async () => {
    for (const options of [{ userAgent: "Googlebot/2.1 (+http://www.google.com/bot.html)" }, { webdriver: true }]) {
      const win = pageWindow(options);
      installSitesErrorReports(win);
      throwOn(win, "boom");
    }
    await settle();
    expect(created.count).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Sites' and the Explorer's reporters on one page", () => {
  const explorerStarted = (win: Window) => {
    installSitesErrorReports(win);
    installErrorReports(win);
    win.__bevyErrorReports!.start({ dsn: EXPLORER_DSN, release: "bevy-web-1.2.3", environment: "dev", consent: true });
  };

  it("sends each error to one project, following the page from /play to a site page and back", async () => {
    const win = pageWindow({ pathname: "/play/app.html" });
    vi.stubGlobal("window", win);
    explorerStarted(win);
    // the app document the Explorer runs in
    throwOn(win, "in the explorer one");
    await vi.waitFor(() => expect(events().filter((item) => project(item) === "2")).toHaveLength(1));
    // a client navigation to a site page, in the same document
    win.location.pathname = "/shop/cart";
    throwOn(win, "on the shop");
    reportCaughtError(new Error("shop render"), { flow: "render" });
    await vi.waitFor(() => expect(events().filter((item) => project(item) === "9")).toHaveLength(2));
    // and back
    win.location.pathname = "/play";
    throwOn(win, "in the explorer two");
    await vi.waitFor(() => expect(events().filter((item) => project(item) === "2")).toHaveLength(2));
    await settle();

    const bySite = events().filter((item) => project(item) === "9").map((item) => item.payload.exception.values[0].value);
    const byExplorer = events().filter((item) => project(item) === "2").map((item) => item.payload.exception.values[0].value);
    expect(bySite).toEqual(["on the shop", "shop render"]);
    expect(byExplorer).toEqual(["in the explorer one", "in the explorer two"]);
  });

  it("keeps what one reporter knows out of the other's events", async () => {
    const win = pageWindow({ pathname: "/play/app.html" });
    vi.stubGlobal("window", win);
    explorerStarted(win);
    win.__bevyErrorReports!.reports([
      { kind: "tags", tags: { wallet: "0xexplorer", session_id: "explorer-session" } },
      { kind: "breadcrumb", level: "info", category: "engine", message: "only in the explorer", timestamp: 1 },
    ]);
    setErrorReportContext({ route: "routes/shop", sid: "site-session" });
    win.location.pathname = "/shop";
    throwOn(win, "site error");
    win.location.pathname = "/play";
    throwOn(win, "explorer error");
    await vi.waitFor(() => expect(events()).toHaveLength(2));
    const fromSite = events().find((item) => project(item) === "9")!.payload;
    const fromExplorer = events().find((item) => project(item) === "2")!.payload;
    expect(fromSite.tags).toEqual({ route: "routes/shop", area: "shop", session_id: "site-session" });
    expect(JSON.stringify(fromSite)).not.toMatch(/explorer-session|0xexplorer|only in the explorer/);
    expect(fromExplorer.tags).toEqual({ wallet: "0xexplorer", session_id: "explorer-session" });
    expect(fromExplorer.release).toBe("bevy-web-1.2.3");
    expect(fromSite.release).toBe("sites-012345678");
  });

  it("leaves the Explorer's document without a site report when Sites has no DSN, and a site page without an Explorer one", async () => {
    const win = pageWindow({ pathname: "/play/app.html", dsn: "" });
    vi.stubGlobal("window", win);
    explorerStarted(win);
    throwOn(win, "explorer one");
    await vi.waitFor(() => expect(events()).toHaveLength(1));
    win.location.pathname = "/docs/creator";
    throwOn(win, "docs error");
    await settle();
    expect(events().map((item) => [project(item), item.payload.exception.values[0].value])).toEqual([["2", "explorer one"]]);
  });
});
