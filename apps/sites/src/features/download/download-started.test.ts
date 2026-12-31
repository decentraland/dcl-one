// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import contract from "@/core/lib/telemetry/telemetry-contract.json";
import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import { DOWNLOAD_CLICK_STORAGE_KEY } from "./download-click";
import { countDownloadVisit, trackDownloadStarted } from "./download-started";

const INSTALLER = "https://installers.example.test/launcher-rust/Decentraland_installer.exe";
const WALLET = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const START = { href: INSTALLER, os: "windows", arch: "amd64", revisit: 0 } as const;

const sendBeacon = vi.fn((_url: string, _body: Blob) => true);

async function sent(): Promise<Array<Record<string, any>>> {
  return Promise.all(sendBeacon.mock.calls.map(async ([, blob]) => JSON.parse(await blob.text())));
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ["Date"] });
  (window as unknown as { __DCL_PUBLIC__: Record<string, string> }).__DCL_PUBLIC__ = { SEGMENT_WRITE_KEY: "key-test" };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0", language: "en-US", maxTouchPoints: 0, sendBeacon });
  window.history.replaceState(null, "", "/download_success?os=windows&utm_source=Partner%20One");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sendBeacon.mockClear();
  restoreTrackedUser();
  sessionStorage.clear();
  delete (window as unknown as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
});

it("sends download_started with the legacy names and values, as the contract lists them", async () => {
  sessionStorage.setItem(DOWNLOAD_CLICK_STORAGE_KEY, JSON.stringify({ click_id: "click-1", clicked_at: 1_700_000_000_000 - 1500 }));
  trackDownloadStarted(START, { sid: "sid-1" });
  const [body] = await sent();
  expect(body).toMatchObject({ type: "track", event: "download_started", anonymousId: "sid-1", writeKey: "key-test" });
  expect(body).not.toHaveProperty("userId");
  expect(body.properties).toEqual({
    utm_source: "partner_one",
    click_id: "click-1",
    ms_since_click: 1500,
    download_target: "desktop_installer",
    href: INSTALLER,
    os: "Windows",
    arch: "amd64",
    auth_state: "anonymous",
    revisit: 0,
    started_at: 1_700_000_000_000,
    track_called_at: 1_700_000_000_000,
    track_delivered_at: 1_700_000_000_000,
    track_deferred: true,
  });
  expect(validateEventAgainst(contract as TelemetryContract, "download_started", body.properties)).toEqual([]);
});

it("names a signed-in visitor only as userId and keeps an invite's wallet out of href", async () => {
  trackDownloadStarted(
    { ...START, os: "macos", arch: "arm64", revisit: 2, href: `${INSTALLER}?referrer=${WALLET}`, place: "download-success-footer" },
    { sid: "sid-1", userId: WALLET },
  );
  const [body] = await sent();
  expect(body.userId).toBe(WALLET.toLowerCase());
  expect(body.properties).toMatchObject({ href: INSTALLER, os: "macOS", arch: "arm64", auth_state: "authenticated", revisit: 2, place: "download-success-footer" });
  expect(JSON.stringify(body.properties).toLowerCase()).not.toContain(WALLET.slice(2).toLowerCase());
  expect(validateEventAgainst(contract as TelemetryContract, "download_started", body.properties)).toEqual([]);
});

it("leaves the account out once a sign-out has started, and a click older than half an hour", async () => {
  sessionStorage.setItem(DOWNLOAD_CLICK_STORAGE_KEY, JSON.stringify({ click_id: "old", clicked_at: 1_700_000_000_000 - 31 * 60 * 1000 }));
  dropTrackedUser();
  trackDownloadStarted(START, { sid: "sid-1", userId: WALLET });
  const [body] = await sent();
  expect(body).not.toHaveProperty("userId");
  expect(body.properties.auth_state).toBe("anonymous");
  expect(body.properties).not.toHaveProperty("click_id");
});

it("sends nothing without a session id", () => {
  trackDownloadStarted(START, { sid: "" });
  expect(sendBeacon).not.toHaveBeenCalled();
});

it("counts this tab's earlier visits per installer", () => {
  expect([countDownloadVisit("windows", "amd64"), countDownloadVisit("windows", "amd64"), countDownloadVisit("macos", "arm64")]).toEqual([0, 1, 0]);
});
