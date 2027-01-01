// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { useAuth } from "./context";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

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
