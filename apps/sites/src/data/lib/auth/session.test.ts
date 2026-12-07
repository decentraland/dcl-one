import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AuthIdentity } from "./types";

const site: AuthIdentity = {
  signer: `0x${"a".repeat(40)}`,
  ephemeral: { address: `0x${"c".repeat(40)}`, privateKey: `0x${"1".repeat(64)}` },
  expiration: new Date(Date.now() + 86400000).toISOString(), authChain: [],
};
const explorer = { ...site, signer: `0x${"b".repeat(40)}` };
let storage: Map<string, string>;
beforeEach(() => {
  vi.resetModules();
  storage = new Map([["dcl:auth:identity:v1", JSON.stringify(site)]]);
  const browser = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", { cookie: "unchanged" });
});
afterEach(() => vi.unstubAllGlobals());

it("uses the explorer identity without modifying the separate website session", async () => {
  const session = await import("./session");
  expect(session.getIdentity()?.signer).toBe(site.signer);
  const listener = vi.fn();
  const unsubscribe = session.subscribe(listener);
  session.setHostIdentity(explorer);
  expect(session.getIdentity()).toBe(explorer);
  expect(listener).toHaveBeenCalledOnce();
  expect(storage.get(session.SESSION_STORAGE_KEY)).toBe(JSON.stringify(site));
  expect(document.cookie).toBe("unchanged");
  session.setHostIdentity(null);
  expect(session.getIdentity()).toBeNull();
  expect(() => session.setIdentity(site)).toThrow("Use the explorer");
  session.setHostIdentity(undefined);
  expect(session.getIdentity()?.signer).toBe(site.signer);
  unsubscribe();
});

it("does not let a website storage event replace the active explorer wallet", async () => {
  const session = await import("./session");
  const unsubscribe = session.subscribe(vi.fn());
  session.setHostIdentity(explorer);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: session.SESSION_STORAGE_KEY }));
  expect(session.getIdentity()).toBe(explorer);
  unsubscribe();
  session.setHostIdentity(undefined);
});

it("leaves the account out of page views when another tab signs it out", async () => {
  const session = await import("./session");
  const { trackedUserDropped } = await import("@/core/lib/telemetry/tracked-user");
  const { sessionChangePending } = await import("./session-change");
  const unsubscribe = session.subscribe(vi.fn());
  expect(session.getIdentity()?.signer).toBe(site.signer);
  storage.delete(session.SESSION_STORAGE_KEY);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: session.SESSION_STORAGE_KEY, newValue: null }));
  expect(session.getIdentity()).toBeNull();
  expect(trackedUserDropped()).toBe(true);
  expect(sessionChangePending()).toBe(true);
  unsubscribe();
});

it("keeps the account in page views when another tab's change leaves it signed in, or signs one in", async () => {
  const session = await import("./session");
  const { trackedUserDropped } = await import("@/core/lib/telemetry/tracked-user");
  const unsubscribe = session.subscribe(vi.fn());
  window.dispatchEvent(Object.assign(new Event("storage"), { key: session.SESSION_STORAGE_KEY }));
  expect(session.getIdentity()?.signer).toBe(site.signer);
  expect(trackedUserDropped()).toBe(false);
  unsubscribe();

  vi.resetModules();
  storage.clear();
  const fresh = await import("./session");
  const tracked = await import("@/core/lib/telemetry/tracked-user");
  const stop = fresh.subscribe(vi.fn());
  storage.set(fresh.SESSION_STORAGE_KEY, JSON.stringify(site));
  window.dispatchEvent(Object.assign(new Event("storage"), { key: fresh.SESSION_STORAGE_KEY }));
  expect(fresh.getIdentity()?.signer).toBe(site.signer);
  expect(tracked.trackedUserDropped()).toBe(false);
  stop();
});

it("does not treat the Explorer's account as signed out by a website storage event", async () => {
  const session = await import("./session");
  const { trackedUserDropped } = await import("@/core/lib/telemetry/tracked-user");
  const unsubscribe = session.subscribe(vi.fn());
  session.setHostIdentity(explorer);
  storage.delete(session.SESSION_STORAGE_KEY);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: session.SESSION_STORAGE_KEY, newValue: null }));
  expect(trackedUserDropped()).toBe(false);
  unsubscribe();
  session.setHostIdentity(undefined);
});

function stubWalletCookie(value = "") {
  const doc = Object.assign(new EventTarget(), { cookie: value, visibilityState: "visible" });
  Object.assign(window, { document: doc, location: { protocol: "https:" } });
  vi.stubGlobal("document", doc);
  return doc;
}

const walletCookie = () => /^dcl_wallet=([^;]*)/.exec(document.cookie)?.[1] || null;

it("points the wallet cookie at the website session or clears it when signed out", async () => {
  stubWalletCookie(`dcl_wallet=${explorer.signer}; Path=/; Max-Age=86400`);
  const session = await import("./session");
  session.resyncWalletCookie();
  expect(walletCookie()).toBe(site.signer);
  expect(document.cookie).toMatch(/Max-Age=86\d{3}/);

  vi.resetModules();
  storage.delete("dcl:auth:identity:v1");
  const signedOut = await import("./session");
  signedOut.resyncWalletCookie();
  expect(document.cookie).toMatch(/^dcl_wallet=; Path=\/; Max-Age=0/);
});

it("reports a changed wallet cookie only when the write took effect", async () => {
  const doc = stubWalletCookie();
  const session = await import("./session");
  expect(session.resyncWalletCookie()).toBe(false);
  expect(session.resyncWalletCookie()).toBe(false);
  doc.cookie = `dcl_wallet=${explorer.signer}; Path=/`;
  expect(session.resyncWalletCookie()).toBe(true);
  expect(walletCookie()).toBe(site.signer);

  let jar = `dcl_wallet=${explorer.signer}`;
  Object.defineProperty(doc, "cookie", { get: () => jar, set: () => {}, configurable: true });
  expect(session.resyncWalletCookie()).toBe(false);
  jar = "";
  expect(session.resyncWalletCookie()).toBe(false);
});

it("reclaims the wallet cookie when this website tab is used again", async () => {
  const doc = stubWalletCookie();
  const session = await import("./session");
  session.resyncWalletCookie();
  const off = session.claimWalletCookieOnUse(window);

  for (const use of [
    () => window.dispatchEvent(new Event("focus")),
    () => window.dispatchEvent(new Event("pointerdown")),
    () => window.dispatchEvent(new Event("pageshow")),
    () => doc.dispatchEvent(new Event("visibilitychange")),
  ]) {
    doc.cookie = `dcl_wallet=${explorer.signer}; Path=/`;
    use();
    expect(walletCookie()).toBe(site.signer);
  }
  doc.cookie = "";
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  expect(walletCookie()).toBeNull();

  off();
  doc.cookie = `dcl_wallet=${explorer.signer}; Path=/`;
  window.dispatchEvent(new Event("focus"));
  expect(walletCookie()).toBe(explorer.signer);
});
