// DOMAIN: Sites' reporter over a fake SDK: nothing loads until an error, what happened before the SDK is up is kept, what is sent is tagged.
import { describe, expect, it, vi } from "vitest";

import type { CaughtOptions, ReportEvent, Sdk } from "@explorer-core/lib/errorReportsCommon";

import { createSitesReporter, type SitesReportContext } from "./reporter";

const CONFIG = { dsn: "https://publickey@o0.ingest.example.test/9", release: "sites-abcdef123", environment: "prod" };
const OWN = ["https://site.example.test"];
const CONTEXT: SitesReportContext = { route: "routes/shop.item.$id", area: "shop", session_id: "sid-1", wallet: undefined };

/** An error whose stack names a script of this site. */
const own = (message: string): Error => Object.assign(new Error(message), { stack: `Error: ${message}\n    at run (https://site.example.test/assets/app-1.js:1:1)` });

function fakeSdk() {
  const started: Array<Parameters<Sdk["start"]>[0]> = [];
  const caught: Array<{ error: unknown; options: CaughtOptions }> = [];
  const sdk: Sdk = {
    start: (options) => started.push(options),
    failure: () => undefined,
    caught: (error, options) => caught.push({ error, options }),
    breadcrumb: () => undefined,
    setTags: () => undefined,
    startSession: () => undefined,
  };
  return { sdk, started, caught };
}

describe("Sites' reporter", () => {
  it("does not load the SDK for an error of a script that is not this site's", () => {
    const load = vi.fn();
    const reporter = createSitesReporter({ config: CONFIG, load, context: () => CONTEXT, origins: OWN });
    reporter.report({ kind: "onerror", error: Object.assign(new Error("x"), { stack: "Error\n    at a (https://js.stripe.example.test/v3.js:1:1)" }) });
    reporter.report({ kind: "unhandledrejection", error: "no place" });
    expect(load).not.toHaveBeenCalled();
  });

  it("loads nothing while no error is raised", () => {
    const load = vi.fn();
    createSitesReporter({ config: CONFIG, load, context: () => CONTEXT, origins: OWN });
    expect(load).not.toHaveBeenCalled();
  });

  it("loads the SDK once, on the first error, and sends what was raised meanwhile in order with the tags of its moment", async () => {
    const { sdk, started, caught } = fakeSdk();
    let release!: (sdk: Sdk) => void;
    const load = vi.fn(() => new Promise<Sdk>((resolve) => (release = resolve)));
    let context = CONTEXT;
    const reporter = createSitesReporter({ config: CONFIG, load, context: () => context, origins: OWN });
    const first = own("first");
    reporter.report({ kind: "onerror", error: first });
    context = { ...CONTEXT, route: "routes/docs", area: "docs", wallet: "0xabc" };
    reporter.report({ kind: "caught", error: new Error("second"), flow: "render", extras: { component_stack: "in A" } });
    expect(load).toHaveBeenCalledTimes(1);
    expect(caught).toEqual([]);
    release(sdk);
    await vi.waitFor(() => expect(caught).toHaveLength(2));
    expect(started[0]).toMatchObject({ ...CONFIG, maxBreadcrumbs: 0 });
    expect(started[0]!.canSend()).toBe(true);
    expect(caught[0]).toMatchObject({ error: first, options: { mechanism: "onerror", handled: false, level: "error", tags: { route: "routes/shop.item.$id", area: "shop", session_id: "sid-1" } } });
    expect(caught[0]!.options.tags).not.toHaveProperty("wallet");
    expect(caught[1]!.options).toMatchObject({ mechanism: "react.error_boundary", handled: true, tags: { route: "routes/docs", area: "docs", wallet: "0xabc", flow: "render" }, extras: { component_stack: "in A" } });
    // once up, the next goes straight through
    reporter.report({ kind: "unhandledrejection", error: own("third") });
    expect(caught).toHaveLength(3);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("holds a bounded number of errors while the SDK loads", async () => {
    const { sdk, caught } = fakeSdk();
    let release!: (sdk: Sdk) => void;
    const reporter = createSitesReporter({ config: CONFIG, load: () => new Promise<Sdk>((resolve) => (release = resolve)), context: () => CONTEXT, origins: OWN });
    for (let i = 0; i < 50; i++) reporter.report({ kind: "onerror", error: own(`e${i}`) });
    release(sdk);
    await vi.waitFor(() => expect(caught.length).toBeGreaterThan(0));
    expect(caught).toHaveLength(20);
  });

  it("gives up for the page when the SDK does not load, and does not try again", async () => {
    const load = vi.fn(() => Promise.reject(new Error("chunk 404")));
    const reporter = createSitesReporter({ config: CONFIG, load, context: () => CONTEXT, origins: OWN });
    reporter.report({ kind: "onerror", error: own("a") });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    reporter.report({ kind: "onerror", error: own("b") });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("sends an event through the rules: its own errors only, each distinct one once", async () => {
    const { sdk, started } = fakeSdk();
    const reporter = createSitesReporter({ config: CONFIG, load: async () => sdk, context: () => CONTEXT, origins: OWN });
    reporter.report({ kind: "onerror", error: own("x") });
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const beforeSend = started[0]!.beforeSend;
    const event = (value: string, filename: string, mechanism = "onerror"): ReportEvent => ({
      exception: { values: [{ type: "Error", value, mechanism: { type: mechanism }, stacktrace: { frames: [{ filename }] } }] },
    });
    expect(beforeSend(event("a", "https://js.stripe.example.test/v3.js"), false)).toBeNull();
    expect(beforeSend(event("a", "https://site.example.test/a.js"), false)).not.toBeNull();
    expect(beforeSend(event("a", "https://site.example.test/a.js"), false)).toBeNull();
    expect(beforeSend(event("b", "https://site.example.test/a.js"), false)).not.toBeNull();
    for (let i = 0; i < 200; i++) beforeSend(event(`distinct ${i}`, "https://site.example.test/a.js"), false);
    expect(beforeSend(event("one more", "https://site.example.test/a.js"), false)).toBeNull();
  });
});
