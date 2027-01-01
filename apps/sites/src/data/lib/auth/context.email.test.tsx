// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useAuth } from "./context";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// What fetch rejects with when the connection is lost, in Chrome, Safari and Firefox.
it.each(["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."])(
  "marks a code request that got no answer (%s), unlike a site that can't ask",
  async (wording) => {
    vi.stubEnv("THIRDWEB_CLIENT_ID", "test-client-id");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError(wording))));
    const { result } = renderHook(() => useAuth());
    const ask = async () => {
      let refused: unknown;
      await act(async () => {
        refused = await result.current.startEmailSignIn("jane.doe@example.com").catch((err: unknown) => err);
      });
      return refused;
    };
    expect(await ask()).toMatchObject({ name: "ThirdwebError", status: 0, unreachable: true });
    vi.stubEnv("THIRDWEB_CLIENT_ID", "");
    const unconfigured = await ask();
    expect(unconfigured).toMatchObject({ name: "ThirdwebError", status: 0 });
    expect(unconfigured).not.toHaveProperty("unreachable");
  },
);

it("passes thirdweb's refusal to send a code on with its status", async () => {
  vi.stubEnv("THIRDWEB_CLIENT_ID", "test-client-id");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Failed to send OTP" }), { status: 429 })));
  const { result } = renderHook(() => useAuth());
  let refused: unknown;
  await act(async () => {
    refused = await result.current.startEmailSignIn("jane.doe@example.com").catch((err: unknown) => err);
  });
  expect(refused).toMatchObject({ name: "ThirdwebError", status: 429 });
});
