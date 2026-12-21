import { describe, expect, it, vi, beforeEach } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { signedFetch } from "../auth/signer";
import type { AuthIdentity } from "../auth/types";
import { entriesQuery, landLocations, locationFor, removeKeys, save, usageQuery, type Selection } from "./client";

vi.mock("../auth/signer", () => ({ signedFetch: vi.fn() }));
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
    expect(failed).toEqual(["a"]);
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
