import { describe, expect, it, vi, beforeEach } from "vitest";
import { destination } from "../catalyst/places/destination.fixture";
import { QueryClient } from "@tanstack/react-query";
import { AuthExpiredError, signedFetch } from "../auth/signer";
import type { AuthIdentity } from "../auth/types";
import { directoryQuery, entriesQuery, landLocations, locationFor, removeKeys, save, usageQuery, type Selection } from "./client";

vi.mock("../auth/signer", async original => ({ ...await original<typeof import("../auth/signer")>(), signedFetch: vi.fn() }));
const send = vi.mocked(signedFetch);
const id = { signer: "0x" + "a".repeat(40) } as AuthIdentity;
const target: Selection = { scope: "scene", realmName: "test.dcl.eth", parcel: "4,-7" };
beforeEach(() => { send.mockReset(); });

describe("scene storage", () => {
  it("binds both world and parcel and signs the encoded key under the storage mount", async () => {
    send.mockResolvedValue(new Response(null, { status: 204 }));
    await save(id, target, "a/b?#", "12345678901234567890");
    expect(send).toHaveBeenCalledWith(id, expect.stringMatching(/\/world-storage\/values\/a%2Fb%3F%23$/), expect.objectContaining({
      method: "PUT", body: '{"value":12345678901234567890}', metadata: { realmName: "test.dcl.eth", parcel: "4,-7" },
    }));
  });
  it("keeps secrets as strings and never fetches their values", async () => {
    const selection = { ...target, scope: "env" } as const;
    send.mockResolvedValueOnce(Response.json({ data: ["TOKEN"], pagination: { total: 1 } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const page = await new QueryClient().fetchQuery(entriesQuery(id, selection, 0));
    expect(page.rows).toEqual([{ key: "TOKEN" }]);
    await save(id, selection, "TOKEN", "123");
    expect(send.mock.calls[1][2]?.body).toBe('{"value":"123"}');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("keeps player, account and parcel caches separate", () => {
    const selection = { ...target, scope: "players", player: id.signer } as const;
    const first = entriesQuery(id, selection, 0).queryKey;
    expect(first.slice(0, 3)).toEqual(["private", id.signer, "storage"]);
    expect(first).not.toEqual(entriesQuery({ ...id, signer: "other" }, selection, 0).queryKey);
    expect(first).not.toEqual(entriesQuery(id, { ...selection, parcel: "0,0" }, 0).queryKey);
    expect(first).not.toEqual(entriesQuery(id, target, 0).queryKey);
    expect(locationFor(selection)).toBe("/storage/players/" + id.signer + "?realm=test.dcl.eth&position=4%2C-7");
  });
  it("blocks unsafe keys, ambiguous realms, malformed data and invalid players before signing", async () => {
    for (const key of ["", ".", "..", "x".repeat(256)]) await expect(save(id, target, key, "1")).rejects.toThrow();
    await expect(save(id, target, "key", "{")).rejects.toThrow(/JSON/);
    await expect(save(id, { ...target, realmName: "typo" }, "key", "1")).rejects.toThrow();
    await expect(save(id, { ...target, scope: "players", player: ".." }, "key", "1")).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it("deletes only selected keys and reports partial failure without clearing a namespace", async () => {
    send.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    const failed = await removeKeys(id, target, ["a", "b"], new AbortController().signal);
    expect(failed).toEqual({ failed: ["a"], reason: expect.stringContaining("permissions") });
    expect(send.mock.calls.map(([, url, init]) => [new URL(url).pathname, init?.method])).toEqual([
      ["/world-storage/values/a", "DELETE"], ["/world-storage/values/b", "DELETE"],
    ]);
  });
  it("stops queued deletes when leaving the scene", async () => {
    const task = new AbortController();
    task.abort();
    await expect(removeKeys(id, target, ["a"], task.signal)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it("paginates player values and reads the quota for that player only", async () => {
    const selection = { ...target, scope: "players", player: id.signer } as const;
    send.mockResolvedValueOnce(Response.json({ data: [{ key: "level", value: 3 }], pagination: { total: 21 } }))
      .mockResolvedValueOnce(Response.json({ usedBytes: 5, maxTotalSizeBytes: 100 }));
    const client = new QueryClient();
    expect((await client.fetchQuery(entriesQuery(id, selection, 20))).rows[0].value).toBe(3);
    expect((await client.fetchQuery(usageQuery(id, selection))).usedBytes).toBe(5);
    expect(send.mock.calls[0][1]).toContain("/players/" + id.signer + "/values?limit=20&offset=20");
    expect(send.mock.calls[1][1]).toContain("/usage/players/" + id.signer);
  });
});

it("includes operator and manager parcels and deduplicates overlapping estate grants", () => {
  const p = { x: "7", y: "-5" };
  const estate = { id: "12", parcels: [p, { x: "8", y: "-5" }] };
  const rows = landLocations({
    ownerParcels: [], updateOperatorParcels: [p], approvedParcels: [], grantorParcels: [{ x: "0", y: "9" }],
    ownerEstates: [], updateOperatorEstates: [], approvedEstates: [estate], grantorEstates: [estate],
  });
  expect(rows.map(r => r.position).sort()).toEqual(["0,9", "7,-5", "8,-5"]);
  expect(rows.every(r => r.realm === "main")).toBe(true);
});

it("releases discarded PUT, DELETE and error bodies", async () => {
  const responses = [200, 200, 403].map(status => new Response("not needed", { status }));
  const cancelled = responses.map(response => vi.spyOn(response.body!, "cancel"));
  for (const response of responses) send.mockResolvedValueOnce(response);
  await save(id, target, "a", "1");
  await removeKeys(id, target, ["a", "b"], new AbortController().signal);
  for (const cancel of cancelled) expect(cancel).toHaveBeenCalledOnce();
});

it.each([401, 429, "expired"])("stops a batch on %s and leaves unprocessed keys selected", async status => {
  send.mockResolvedValueOnce(new Response(null, { status: 204 }));
  if (typeof status === "number") send.mockResolvedValueOnce(new Response("stop", { status }));
  else send.mockRejectedValueOnce(new AuthExpiredError());
  const result = await removeKeys(id, target, ["a", "b", "c"], new AbortController().signal);
  expect(result.failed).toEqual(["b", "c"]);
  expect(result.reason).toMatch(/sign in|too many|expired/i);
  expect(send).toHaveBeenCalledTimes(2);
});

it("cancels the current delete without starting another", async () => {
  const controller = new AbortController();
  send.mockImplementationOnce(async (_, __, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(controller.signal.reason));
  }));
  const task = removeKeys(id, target, ["a", "b"], controller.signal);
  controller.abort();
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenCalledOnce();
});

it("paginates Shared with its own total and location", async () => {
  send.mockResolvedValueOnce(Response.json({
    data: [{ worldName: "shared.eth", title: "Gallery", baseParcel: "1,2", realmKind: "world" }],
    pagination: { total: 21 },
  }));
  const result = await new QueryClient().fetchQuery(directoryQuery(id, "Shared", 20));
  expect(send.mock.calls[0][1]).toContain("/collaborator?limit=20&offset=20");
  expect(result).toEqual({ total: 21, rows: [{ realm: "shared.eth", title: "Gallery", position: "1,2" }] });
});

it("requests only Genesis City scenes in creation order before paging", async () => {
  const fetcher = vi.fn(async (_url: string) => Response.json({
    ok: true, total: 21, data: [{
      ...destination({ title: "Gallery", owner: id.signer }),
      contact_email: null, content_rating: null, disabled: false, disabled_at: null, dislikes: 0,
      ranking: null, sdk: null, deployed_at: null, is_private: false, user_like: false,
      user_dislike: false, like_score: null,
    }],
  }));
  vi.stubGlobal("fetch", fetcher);
  try {
    const result = await new QueryClient().fetchQuery(directoryQuery(id, "My scenes", 20));
    const query = new URL(fetcher.mock.calls[0][0]).searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      owner: id.signer, only_places: "true", order_by: "created_at", offset: "20", limit: "20",
    });
    expect(result).toEqual({ rows: [{ realm: "main", title: "Gallery", position: "1,2" }], total: 21 });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("rejects an incomplete My scenes page instead of showing a misleading count", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ ok: true, total: 1, data: [{}] }));
  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await expect(client.fetchQuery(directoryQuery(id, "My scenes", 0))).rejects.toThrow("Incomplete scene list");
  } finally {
    vi.unstubAllGlobals();
  }
});
