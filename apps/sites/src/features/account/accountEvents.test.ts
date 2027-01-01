import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import generatedContract from "@/core/lib/telemetry/telemetry-contract.json";
import { dropTrackedUser, restoreTrackedUser } from "@/core/lib/telemetry/tracked-user";
import { validateEventAgainst, type TelemetryContract } from "@/core/lib/telemetry/validate";

import * as events from "./accountEvents";
import { ACCOUNT_COPY } from "./copy";

const WALLET = `0x${"ab".repeat(20)}`;
const session = async () => ({ sid: "sid-example", userId: WALLET });
const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));

function stubBrowser(path = "/account/wallets", publicEnv: Record<string, string> = { SEGMENT_WRITE_KEY: "sites-key-example", SHOP_SEGMENT_WRITE_KEY: "shop-key-example" }) {
  const location = { href: `https://sites.example${path}`, pathname: path, search: "" };
  vi.stubGlobal("performance", { getEntriesByType: () => [] });
  vi.stubGlobal("window", { location, __DCL_PUBLIC__: publicEnv });
  vi.stubGlobal("document", { referrer: "", title: "Account" });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0 Safari/537.36", language: "en" });
}

/** The requests that left for Segment, parsed. */
function sent(): Array<Record<string, any>> {
  return fetchMock.mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
}

const contract = generatedContract as unknown as TelemetryContract;

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  stubBrowser();
});
afterEach(() => {
  restoreTrackedUser();
  vi.unstubAllGlobals();
});

describe("when an Account page reports what the member did", () => {
  it.each([
    ["Open BUY MANA modal", () => events.reportBuyManaOpened(session), {}],
    ["Delete Account Request", () => events.reportDeleteAccountRequest(session).succeeded(), {}],
    ["Delete Account Success", () => events.reportDeleteAccountRequest(session).succeeded(), {}],
    ["Delete Account Failure", () => events.reportDeleteAccountRequest(session).failed(new Error(ACCOUNT_COPY.magicDeletion.rateLimited)), { error: ACCOUNT_COPY.magicDeletion.rateLimited }],
  ])("should send %s to the Sites source as the contract has it, with the wallet only as userId", async (name, report, properties) => {
    await report();
    const body = sent().find((message) => message.event === name);
    expect(body).toMatchObject({ type: "track", event: name, writeKey: "sites-key-example", anonymousId: "sid-example", userId: WALLET });
    const { story: _story, ...own } = body!.properties;
    expect(own).toEqual(properties);
    expect(validateEventAgainst(contract, name, body!.properties)).toEqual([]);
    expect(JSON.stringify(body!.properties)).not.toContain(WALLET);
  });

  it("should send the request before how the deletion ended", async () => {
    const report = events.reportDeleteAccountRequest(session);
    await report.failed(new Error(ACCOUNT_COPY.magicDeletion.failed));
    expect(sent().map((message) => message.event)).toEqual(["Delete Account Request", "Delete Account Failure"]);
  });

  it("should not send the text of an error the page did not word", async () => {
    await events.reportDeleteAccountRequest(session).failed(new Error(`Magic RPC failed for ${WALLET}`));
    await events.reportDeleteAccountRequest(session).failed("not an error");
    const failures = sent().filter((message) => message.event === "Delete Account Failure");
    expect(failures.map((message) => message.properties.error)).toEqual(["Unknown error", "Unknown error"]);
  });

  it("should keep the account on the deletion's outcome once the sign-out that follows it has started", async () => {
    const report = events.reportDeleteAccountRequest(session);
    await Promise.resolve();
    dropTrackedUser();
    await report.succeeded();
    expect(sent().find((message) => message.event === "Delete Account Success")).toMatchObject({ userId: WALLET });
  });

  it("should leave the account out while a sign-out is in progress", async () => {
    dropTrackedUser();
    await events.reportBuyManaOpened(session);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).not.toHaveProperty("userId");
  });

  it("should send nothing and not throw when there is no session or its lookup fails", async () => {
    await events.reportBuyManaOpened(async () => null);
    await events.reportDeleteAccountRequest(() => Promise.reject(new Error("offline"))).succeeded();
    expect(sent()).toEqual([]);
  });
});
