// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import contract from "@/core/lib/telemetry/telemetry-contract.json";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { trackBlogNewsletterSubscribed } from "./newsletter";

const sendBeacon = vi.fn((_url: string, _body: Blob) => true);

beforeEach(() => {
  (window as unknown as { __DCL_PUBLIC__: Record<string, string> }).__DCL_PUBLIC__ = { SEGMENT_WRITE_KEY: "key-test" };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0", language: "en-US", sendBeacon });
  window.history.replaceState(null, "", "/blog");
});
afterEach(() => {
  vi.unstubAllGlobals();
  sendBeacon.mockClear();
  delete (window as unknown as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
});

it("sends Subscribe Newsletter with no properties: no address, no account", async () => {
  trackBlogNewsletterSubscribed("sid-1");
  expect(sendBeacon).toHaveBeenCalledOnce();
  const body = JSON.parse(await sendBeacon.mock.calls[0]![1].text());
  expect(body).toMatchObject({ type: "track", event: "Subscribe Newsletter", anonymousId: "sid-1", writeKey: "key-test", properties: {} });
  expect(body).not.toHaveProperty("userId");
  expect(JSON.stringify(body)).not.toContain("@");
  expect(validateEventAgainst(contract as TelemetryContract, "Subscribe Newsletter", body.properties)).toEqual([]);
});
