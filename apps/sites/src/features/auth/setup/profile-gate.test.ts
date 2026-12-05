import { afterEach, describe, expect, it, vi } from "vitest";

const profile = vi.hoisted(() => ({ state: vi.fn<typeof import("@/data/lib/catalyst/social/profile").profileState>() }));
vi.mock("@/data/lib/catalyst/social/profile", () => ({ profileState: profile.state }));

import { ensureProfile, hasExplicitRedirect, nextAfterSignIn, quickSetupPath, skipSetup } from "./profile-gate";

const HERE = new URL("https://decentraland.org/auth/login");
const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const REFERRER = `0x${"ab".repeat(20)}`;

const ACCOUNT = `0x${"cd".repeat(20)}`;
const PEER = "https://peer.decentraland.org";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("quickSetupPath", () => {
  it("names the target and the referrer", () => {
    expect(quickSetupPath("/download?referrer=x", REFERRER)).toBe(
      `/auth/quick-setup?redirectTo=%2Fdownload%3Freferrer%3Dx&referrer=${REFERRER}`,
    );
    expect(quickSetupPath("/", null)).toBe("/auth/quick-setup?redirectTo=%2F");
  });
});

describe("hasExplicitRedirect", () => {
  it("is false for a return to a request page or the sign-in on this host", () => {
    expect(hasExplicitRedirect("/auth/requests/abc?flow=deeplink", false, HERE)).toBe(false);
    expect(hasExplicitRedirect("/auth/login?x=1", true, HERE)).toBe(false);
  });

  it("is true for any other target, or a social return without one", () => {
    expect(hasExplicitRedirect("/shop", false, HERE)).toBe(true);
    expect(hasExplicitRedirect("https://other.example/auth/requests/abc", false, HERE)).toBe(true);
    expect(hasExplicitRedirect(null, true, HERE)).toBe(true);
    expect(hasExplicitRedirect(null, false, HERE)).toBe(false);
  });
});

describe("skipSetup", () => {
  const base = { search: new URLSearchParams(), redirectTo: "/download", here: HERE, userAgent: DESKTOP, onboardingToExplorer: false };

  it("sets up a desktop web sign-in", () => {
    expect(skipSetup(base)).toBe(false);
  });

  it("skips on a phone, whose app makes the profile", () => {
    expect(skipSetup({ ...base, userAgent: IPHONE })).toBe(true);
  });

  it.each(["alternative", "ios", "android", "creator-hub"])("skips for the %s target, on the page or in its target", (id) => {
    expect(skipSetup({ ...base, search: new URLSearchParams({ targetConfigId: id }) })).toBe(true);
    expect(skipSetup({ ...base, redirectTo: `/auth/requests/x?targetConfigId=${id}` })).toBe(true);
  });

  it("does not skip for the default or an unknown target", () => {
    expect(skipSetup({ ...base, search: new URLSearchParams({ targetConfigId: "default" }) })).toBe(false);
    expect(skipSetup({ ...base, search: new URLSearchParams({ targetConfigId: "constructor" }) })).toBe(false);
  });

  it("takes the page's own known target over its redirect's, even the default", () => {
    const search = new URLSearchParams({ targetConfigId: "default" });
    expect(skipSetup({ ...base, search, redirectTo: "/auth/requests/x?targetConfigId=alternative" })).toBe(false);
    const unknown = new URLSearchParams({ targetConfigId: "constructor" });
    expect(skipSetup({ ...base, search: unknown, redirectTo: "/auth/requests/x?targetConfigId=alternative" })).toBe(true);
  });

  it("under the rollout, skips an Explorer sign-in but not a web one", () => {
    expect(skipSetup({ ...base, onboardingToExplorer: true, redirectTo: "/auth/requests/x" })).toBe(true);
    expect(skipSetup({ ...base, onboardingToExplorer: true, redirectTo: null })).toBe(true);
    expect(skipSetup({ ...base, onboardingToExplorer: true, redirectTo: "/download" })).toBe(false);
    expect(skipSetup({ ...base, onboardingToExplorer: false, redirectTo: "/auth/requests/x" })).toBe(false);
  });
});

describe("ensureProfile", () => {
  it("goes on with a named profile", async () => {
    profile.state.mockResolvedValue("complete");
    expect(await ensureProfile(ACCOUNT, { redirectTo: "/download", referrer: REFERRER, daoPeer: PEER })).toEqual({ kind: "ready" });
    expect(profile.state).toHaveBeenCalledWith(ACCOUNT, { signal: undefined, daoPeer: PEER });
  });

  it("sends an account without one to the setup", async () => {
    profile.state.mockResolvedValue("incomplete");
    expect(await ensureProfile(ACCOUNT, { redirectTo: "/download", referrer: REFERRER, daoPeer: PEER })).toEqual({
      kind: "setup",
      href: quickSetupPath("/download", REFERRER),
    });
  });

  it("sends one whose target is the setup to that setup, never to a setup inside it", async () => {
    profile.state.mockResolvedValue("incomplete");
    const setup = quickSetupPath("/download", REFERRER);
    expect(await ensureProfile(ACCOUNT, { redirectTo: setup, referrer: REFERRER, daoPeer: PEER })).toEqual({ kind: "setup", href: setup });
  });

  it("stops when the profile can't be read", async () => {
    profile.state.mockResolvedValue("unknown");
    expect(await ensureProfile(ACCOUNT, { redirectTo: "/download", referrer: null, daoPeer: null })).toEqual({ kind: "unknown" });
  });
});

describe("nextAfterSignIn", () => {
  function at(href: string, userAgent = DESKTOP) {
    vi.stubGlobal("window", { location: { href } });
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
  }
  const opts = { redirectTo: "https://evil.example/x", referrer: REFERRER, onboardingToExplorer: false, daoPeer: PEER };

  it("checks the profile, and sends a setup back to a path on this site", async () => {
    at("https://decentraland.org/auth/login");
    profile.state.mockResolvedValue("incomplete");
    expect(await nextAfterSignIn(ACCOUNT, opts)).toEqual({ kind: "setup", href: quickSetupPath("/", REFERRER) });
  });

  it("is ready without a check when the sign-in skips the setup", async () => {
    at("https://decentraland.org/auth/login?targetConfigId=ios");
    expect(await nextAfterSignIn(ACCOUNT, opts)).toEqual({ kind: "ready" });
    at("https://decentraland.org/auth/login", IPHONE);
    expect(await nextAfterSignIn(ACCOUNT, opts)).toEqual({ kind: "ready" });
    expect(profile.state).not.toHaveBeenCalled();
  });
});
