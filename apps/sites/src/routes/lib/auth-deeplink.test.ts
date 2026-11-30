import { describe, expect, it, vi } from "vitest";

import type { AuthIdentity } from "@/data/lib/auth/types";

import {
  authApiUrlFor,
  deepLinkLoginPath,
  deepLinkSessionStep,
  getAuthRequestId,
  getDeepLinkTarget,
  getExplorerDeeplink,
  getSigninDeeplink,
  handOffIdentity,
  identityBindingFor,
  isBridgeOnlyEnabled,
  isDeepLinkFlowEnabled,
  isReauthenticated,
  isSessionMismatch,
  isValidUuidV4,
  MIN_HANDOFF_LIFETIME_MS,
  normalizeLoginMethod,
  resolveAuthApiUrl,
  startsRequestRecovery,
  withReauthMarker,
} from "./auth-deeplink";

const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";
const IDENTITY_ID = "9b2c1a1e-4c3d-4f5e-8a6b-7c8d9e0f1a2b";
const SENDER = "0xabc0000000000000000000000000000000000001";

describe("deep-link request flags", () => {
  it("reads flow, bridgeOnly and authRequestId from the query and never recovers a request for the handoff", () => {
    for (const [query, enabled] of [
      ["flow=deeplink", true],
      ["flow=DeepLink", true],
      ["flow=polling", false],
      ["", false],
    ] as const) {
      expect(isDeepLinkFlowEnabled(new URLSearchParams(query)), query).toBe(enabled);
    }
    for (const [query, enabled] of [
      ["bridgeOnly", true],
      ["bridgeOnly=true", true],
      ["bridgeOnly=TRUE", true],
      ["bridgeOnly=false", false],
      ["", false],
    ] as const) {
      expect(isBridgeOnlyEnabled(new URLSearchParams(query)), query).toBe(enabled);
    }
    expect(getAuthRequestId(new URLSearchParams("authRequestId=abc-123"))).toBe("abc-123");
    expect(getAuthRequestId(new URLSearchParams(""))).toBeNull();

    expect(startsRequestRecovery({ isDeepLink: true, valid: true })).toBe(false);
    expect(startsRequestRecovery({ isDeepLink: false, valid: true })).toBe(true);
    expect(startsRequestRecovery({ isDeepLink: false, valid: false })).toBe(false);
  });

  it("only accepts canonical UUID v4 route ids", () => {
    expect(isValidUuidV4(REQUEST_ID)).toBe(true);
    expect(isValidUuidV4(REQUEST_ID.toUpperCase())).toBe(true);
    expect(isValidUuidV4("123e4567-e89b-12d3-a456-426614174000")).toBe(false);
    expect(isValidUuidV4("not-a-uuid")).toBe(false);
    expect(isValidUuidV4("")).toBe(false);
  });
});

describe("client deep links", () => {
  it("builds the signin deep link from the identity, the route id and bridgeOnly, percent-encoded and without dclenv", () => {
    expect(getSigninDeeplink(undefined, IDENTITY_ID, false, REQUEST_ID)).toBe(
      `decentraland://open?signin=${IDENTITY_ID}&authRequestId=${REQUEST_ID}`,
    );
    expect(getSigninDeeplink(undefined, IDENTITY_ID, true, REQUEST_ID)).toBe(
      `decentraland://open?signin=${IDENTITY_ID}&bridgeOnly=true&authRequestId=${REQUEST_ID}`,
    );
    expect(getSigninDeeplink(undefined, IDENTITY_ID)).not.toContain("dclenv");
    expect(getSigninDeeplink(undefined, "a b&c")).toBe("decentraland://open?signin=a+b%26c");
  });

  it("builds the bare explorer deep link with only the flags it was given", () => {
    expect(getExplorerDeeplink()).toBe("decentraland://");
    expect(getExplorerDeeplink(undefined, true)).toBe("decentraland://?bridgeOnly=true");
    expect(getExplorerDeeplink(undefined, false, "req-1")).toBe(
      "decentraland://?authRequestId=req-1",
    );
    expect(getExplorerDeeplink("dcl-creator-hub://", true, "req-1")).toBe(
      "dcl-creator-hub://?bridgeOnly=true&authRequestId=req-1",
    );
  });
});

describe("getDeepLinkTarget", () => {
  it("hands a Creator Hub sign-in back to Creator Hub", () => {
    const params = new URLSearchParams("targetConfigId=creator-hub&flow=deeplink");
    expect(getDeepLinkTarget(params)).toEqual({
      appName: "Creator Hub",
      deepLink: "dcl-creator-hub://",
      holdsVerifier: true,
    });
  });

  it("hands any other sign-in back to the Explorer", () => {
    for (const query of ["", "targetConfigId=unknown", "targetConfigId=__proto__"]) {
      expect(getDeepLinkTarget(new URLSearchParams(query)), query).toEqual({
        appName: "Decentraland",
        deepLink: "decentraland://",
        holdsVerifier: false,
      });
    }
  });
});

describe("identityBindingFor", () => {
  it("binds the identity only for an app that holds a verifier", () => {
    const loadedFor = (query: string, id = REQUEST_ID) => ({
      id,
      deepLinkIdValid: isValidUuidV4(id),
      target: getDeepLinkTarget(new URLSearchParams(query)),
    });
    expect(identityBindingFor(loadedFor("targetConfigId=creator-hub"))).toBe(REQUEST_ID);
    expect(identityBindingFor(loadedFor("targetConfigId=creator-hub", "not-a-uuid"))).toBe(
      undefined,
    );
    for (const query of ["", "targetConfigId=alternative", "targetConfigId=unknown"]) {
      expect(identityBindingFor(loadedFor(query)), query).toBe(undefined);
    }
  });
});

describe("authApiUrlFor", () => {
  it("targets the auth-api fanout host, keeps the same-origin prefix on dev origins and lets AUTH_API_URL override", () => {
    expect(authApiUrlFor("example.org")).toBe("https://auth-api.example.org");
    expect(authApiUrlFor("Example.COM")).toBe("https://auth-api.example.com");
    for (const host of ["localhost", "localhost:5173", "dev.example.org:5173", ""]) {
      expect(authApiUrlFor(host), host).toBe("/auth-api");
    }
    expect(resolveAuthApiUrl("https://auth.example.com/", "app.example.com")).toBe(
      "https://auth.example.com",
    );
    expect(resolveAuthApiUrl("  ", "example.org")).toBe("https://auth-api.example.org");
    expect(resolveAuthApiUrl(undefined, "localhost:5173")).toBe("/auth-api");
  });
});

function identityFor(signer: string): AuthIdentity {
  return {
    signer,
    ephemeral: {
      address: "0x2222222222222222222222222222222222222222",
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    },
    expiration: new Date(Date.now() + 60_000).toISOString(),
    authChain: [
      { type: "SIGNER", payload: signer, signature: "" },
      { type: "ECDSA_EPHEMERAL", payload: "Decentraland Login", signature: "0xsig" },
    ],
  };
}

describe("normalizeLoginMethod", () => {
  it("names an app's method as the sign-in page's option", () => {
    expect(normalizeLoginMethod("METAMASK")).toBe("metamask");
    expect(normalizeLoginMethod(" Google ")).toBe("google");
    expect(normalizeLoginMethod("walletconnect")).toBe("wallet-connect");
    expect(normalizeLoginMethod("WALLET_CONNECT")).toBe("wallet-connect");
    expect(normalizeLoginMethod("twitter")).toBe("x");
    expect(normalizeLoginMethod("")).toBe("");
  });
});

describe("isSessionMismatch", () => {
  it("flags a managed session asked for a wallet, and a wallet session asked for email or a social provider", () => {
    for (const method of ["METAMASK", "coinbase", "rabby", "walletconnect", "wallet-connect", "fortmatic"]) {
      expect(isSessionMismatch("managed", method)).toBe(true);
      expect(isSessionMismatch("web3", method)).toBe(false);
    }
    for (const method of ["email", "GOOGLE", "apple", "discord", "x", "twitter"]) {
      expect(isSessionMismatch("web3", method)).toBe(true);
      expect(isSessionMismatch("managed", method)).toBe(false);
    }
  });

  it("never flags a session whose kind wasn't recorded, no method, or a method it doesn't know", () => {
    expect(isSessionMismatch(null, "metamask")).toBe(false);
    expect(isSessionMismatch(null, "google")).toBe(false);
    expect(isSessionMismatch("web3", "")).toBe(false);
    expect(isSessionMismatch("managed", "")).toBe(false);
    expect(isSessionMismatch("web3", "something-new")).toBe(false);
  });
});

describe("deepLinkSessionStep", () => {
  const NOW = Date.parse("2026-11-30T12:00:00Z");
  const at = (offset: number) => ({ ...identityFor(SENDER), expiration: new Date(NOW + offset).toISOString() });
  const live = at(7 * 24 * 60 * 60 * 1000);
  const opts = { now: NOW };

  it("hands over a live session that fits the app's method, whatever it signed in with", () => {
    expect(deepLinkSessionStep(live, "managed", "", opts)).toEqual({ kind: "continue", identity: live });
    expect(deepLinkSessionStep(live, "web3", "METAMASK", opts)).toEqual({ kind: "continue", identity: live });
    expect(deepLinkSessionStep(live, "managed", "google", opts)).toEqual({ kind: "continue", identity: live });
    expect(deepLinkSessionStep(live, null, "metamask", opts)).toEqual({ kind: "continue", identity: live });
  });

  it("sends a visitor without a live session to sign in, and signs a mismatched one out first", () => {
    expect(deepLinkSessionStep(null, null, "", opts)).toEqual({ kind: "sign_in", signOutFirst: false });
    expect(deepLinkSessionStep(at(-1), "web3", "", opts)).toEqual({ kind: "sign_in", signOutFirst: false });
    expect(deepLinkSessionStep(live, "managed", "metamask", opts)).toEqual({ kind: "sign_in", signOutFirst: true });
    expect(deepLinkSessionStep(live, "web3", "email", opts)).toEqual({ kind: "sign_in", signOutFirst: true });
  });

  it("never hands over a session with a day or less left: it is signed out so a fresh one replaces it", () => {
    expect(deepLinkSessionStep(at(MIN_HANDOFF_LIFETIME_MS), "managed", "", opts)).toEqual({
      kind: "sign_in",
      signOutFirst: true,
    });
    expect(deepLinkSessionStep(at(60_000), null, "", opts)).toEqual({ kind: "sign_in", signOutFirst: true });
    const justOverADay = at(MIN_HANDOFF_LIFETIME_MS + 60_000);
    expect(deepLinkSessionStep(justOverADay, "managed", "", opts)).toEqual({ kind: "continue", identity: justOverADay });
  });

  it("accepts whatever the visitor signed in with after this page signed them out, but still not a dying session", () => {
    const back = { ...opts, reauthenticated: true };
    expect(deepLinkSessionStep(live, "managed", "metamask", back)).toEqual({ kind: "continue", identity: live });
    expect(deepLinkSessionStep(at(60_000), "managed", "", back)).toEqual({ kind: "sign_in", signOutFirst: true });
  });
});

describe("the reauthentication marker", () => {
  it("marks the request URL the visitor comes back to, keeping its query", () => {
    const returnTo = `/auth/requests/${REQUEST_ID}?loginMethod=METAMASK&flow=deeplink&bridgeOnly`;
    const marked = withReauthMarker(returnTo);
    expect(marked.startsWith(`/auth/requests/${REQUEST_ID}?`)).toBe(true);
    const params = new URLSearchParams(marked.split("?")[1]);
    expect(params.get("loginMethod")).toBe("METAMASK");
    expect(isDeepLinkFlowEnabled(params)).toBe(true);
    expect(isBridgeOnlyEnabled(params)).toBe(true);
    expect(isReauthenticated(params)).toBe(true);
    expect(isReauthenticated(new URLSearchParams(returnTo.split("?")[1]))).toBe(false);
    expect(withReauthMarker(marked)).toBe(marked);
  });
});

describe("deepLinkLoginPath", () => {
  it("comes back to the request and starts the app's method, named as the sign-in page names it", () => {
    const returnTo = `/auth/requests/${REQUEST_ID}?targetConfigId=alternative&flow=deeplink&bridgeOnly`;
    expect(deepLinkLoginPath(returnTo, "")).toBe(`/auth/login?redirectTo=${encodeURIComponent(returnTo)}`);
    expect(deepLinkLoginPath(returnTo, "METAMASK")).toBe(
      `/auth/login?redirectTo=${encodeURIComponent(returnTo)}&loginMethod=metamask`,
    );
    expect(deepLinkLoginPath(returnTo, "walletconnect")).toBe(
      `/auth/login?redirectTo=${encodeURIComponent(returnTo)}&loginMethod=wallet-connect`,
    );
    expect(deepLinkLoginPath(returnTo, "twitter")).toBe(
      `/auth/login?redirectTo=${encodeURIComponent(returnTo)}&loginMethod=x`,
    );
    expect(deepLinkLoginPath(returnTo, "a&b=c")).toBe(
      `/auth/login?redirectTo=${encodeURIComponent(returnTo)}&loginMethod=a%26b%3Dc`,
    );
  });
});

describe("handOffIdentity", () => {
  it("posts the session's identity and returns the id the app picks it up by", async () => {
    const identity = identityFor(SENDER);
    const postIdentity = vi.fn(async () => ({ identityId: IDENTITY_ID }));
    expect(await handOffIdentity(identity, postIdentity)).toEqual({ kind: "ok", identityId: IDENTITY_ID });
    expect(postIdentity).toHaveBeenCalledWith(identity);
  });

  it("reports a failed post with its message, or a generic one", async () => {
    const identity = identityFor(SENDER);
    expect(
      await handOffIdentity(identity, async () => {
        throw new Error("Failed to create identity");
      }),
    ).toEqual({ kind: "post_error", message: "Failed to create identity" });
    expect(
      await handOffIdentity(identity, async () => {
        throw {};
      }),
    ).toEqual({ kind: "post_error", message: "Unknown error" });
  });
});
