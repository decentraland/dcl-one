import { describe, expect, it } from "vitest";
import { loader as signIn } from "./sign-in";
import { loader as setup } from "./auth.setup";
import { loader as avatar } from "./auth.avatar-setup";
import { loader as callback } from "./auth.mobile_.callback";

const origin = "https://example.test";
const inviter = "0x" + "ab".repeat(20);
const id = "36122978-6a19-4465-a9ba-4b618135e49f";
const state = (requestId: string | null) => btoa(JSON.stringify({
  customData: JSON.stringify({ isMobileFlow: true, authRequestId: requestId, nonce: "pending" }),
}));

describe("legacy sign-in entry points", () => {
  it.each([
    ["/sign-in", signIn], ["/auth/setup", setup], ["/auth/avatar-setup", avatar],
  ] as const)("keeps the local return path and inviter at %s", (path, loader) => {
    const target = "/shop?category=items#new";
    const params = new URLSearchParams({ redirectTo: origin + target, referrer: inviter, new_user: "1", token: "drop" });
    const response = loader({ request: new Request(origin + path + "?" + params) });
    expect(response.status).toBe(302);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Location")).toBe("/auth/login?redirectTo=" + encodeURIComponent(target) + "&referrer=" + inviter + "&newUser");
  });

  it.each(["//external.test", "https://external.test", "/sign-in?redirectTo=/shop", "/%73ign-in/", "/auth/login", "/auth/setup"])(
    "discards unsafe or looping destination %s", target => {
      const params = new URLSearchParams({ redirectTo: target, referrer: "invalid" });
      const response = signIn({ request: new Request(origin + "/sign-in?" + params) });
      expect(response.headers.get("Location")).toBe("/auth/login?redirectTo=%2F");
    },
  );
});

describe("legacy mobile callback", () => {
  function load(params: Record<string, string>) {
    return callback({ request: new Request(origin + "/auth/mobile/callback?" + new URLSearchParams(params)) });
  }
  it("sends Magic state to the shared nonce-checking callback", () => {
    const params = { state: state(id), magic_oauth_request_id: "abc" };
    const response = load(params);
    expect(response.headers.get("Location")).toBe("/auth/callback?" + new URLSearchParams(params));
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
  it("restarts on mobile with the request and analytics IDs when state is absent", () => {
    expect(load({ authRequestId: id, u: "a", s: "b" }).headers.get("Location")).toBe("/auth/mobile?authRequestId=" + id + "&u=a&s=b");
  });
  it("never switches a mobile return to a web wallet callback", () => {
    expect(load({ state: state(id), next: "/shop", authResult: "x" }).headers.get("Location")).toBe("/auth/mobile?authRequestId=" + id);
  });
  it("never downgrades a damaged or mismatched request to an unbound handoff", () => {
    for (const params of [{ state: state("bad") }, { state: state(null), authRequestId: id }, { authRequestId: "bad" }]) {
      expect(load(params as Record<string, string>).headers.get("Location")).toBe("/auth/mobile?authRequestId=");
    }
  });
});
