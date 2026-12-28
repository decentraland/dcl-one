import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
vi.mock("../client", async (original) => ({ ...await original<typeof import("../client")>(), getJSON: vi.fn(), signedGetJSON: vi.fn(), getJSONWithState: vi.fn(), signedGetJSONWithState: vi.fn() }));
vi.mock("../schema-drift", () => ({ reportSchemaDrift: vi.fn() }));
import { reportSchemaDrift } from "../schema-drift";
import { getJSON, getJSONWithState, signedGetJSONWithState } from "../client";
const read = <T,>(body: T, population: "fresh" | "stale" | "unavailable" | null = null) => ({ body, population });
import type { DestinationSchema } from "../generated-schemas/places";
import { fetchDestinations, hiddenFromBrowse, loadWorldPlace, resolveLegacyPlace } from "./destinations";
import { mapPlace } from "./index";
import type { AuthIdentity } from "../../auth/types";
import { destination } from "./destination.fixture";

describe("when browsing the unified destinations feed", () => {
  let row: z.infer<typeof DestinationSchema>;
  let identity: AuthIdentity;
  beforeEach(() => {
    row = { id: "world-id", kind: "world", title: "A world", description: "World discovery", image: "https://example.com/world.png", owner: "0x1111111111111111111111111111111111111111", positions: [], base_position: "", contact_name: "Creator", contact_email: null, content_rating: null, disabled: false, disabled_at: null, created_at: null, updated_at: null, favorites: 4, likes: 8, dislikes: 2, categories: ["music"], highlighted: false, highlighted_image: null, ranking: null, sdk: null, creator_address: null, deployed_at: null, world: true, world_name: "sample.dcl.eth", is_private: false, user_favorite: false, user_like: false, user_dislike: false, user_count: null, user_visits: 9, like_rate: .8, like_score: null };
    identity = { signer: row.owner ?? "", ephemeral: { address: "0x2222222222222222222222222222222222222222", privateKey: "0x01" }, expiration: "2099-01-01T00:00:00Z", authChain: [] };
    vi.mocked(getJSONWithState).mockResolvedValue(read({ ok: true, data: [row], total: 1 }));
    vi.mocked(getJSON).mockResolvedValue({ ok: true, data: [row], total: 1 });
    vi.mocked(signedGetJSONWithState).mockResolvedValue(read({ ok: true, data: [row], total: 1 }));
  });
  afterEach(() => vi.resetAllMocks());

  it("should order by activity and request live decorations from the destinations endpoint", async () => {
    await fetchDestinations({ limit: 40 });
    expect(getJSONWithState).toHaveBeenCalledWith("/places/api/destinations", expect.objectContaining({ query: expect.objectContaining({ order_by: "most_active", limit: 40, with_realms_detail: true, with_live_events: true }) }));
  });

  it("should scope a detail lookup to the requested id and include its running event", async () => {
    vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ ok: true, data: [{ ...row, live: true, live_event_name: "Encore" }], total: 1 }));
    const result = await fetchDestinations({ ids: row.id, limit: 1 });
    expect(getJSONWithState).toHaveBeenCalledWith("/places/api/destinations", expect.objectContaining({ query: expect.objectContaining({ ids: row.id, limit: 1, with_live_events: true }) }));
    expect(result.data).toMatchObject([{ id: row.id, live: true, live_event_name: "Encore" }]);
  });

  it("should preserve world locations and unavailable presence in rendered card data", async () => {
    await expect(fetchDestinations().then((result) => mapPlace(result.data[0]!))).resolves.toMatchObject({ coords: "sample.dcl.eth", players: null, rating: 80 });
  });

  it("should read personal favourites with the current signed identity", async () => {
    await fetchDestinations({ only_favorites: true, offset: 60 }, { identity });
    expect(signedGetJSONWithState).toHaveBeenCalledWith("/places/api/destinations", expect.objectContaining({ identity, query: expect.objectContaining({ only_favorites: true, offset: 60 }) }));
    expect(getJSONWithState).not.toHaveBeenCalled();
  });

  describe("and a destination row has schema drift", () => {
    beforeEach(() => { vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ ok: true, data: [row, { ...row, kind: "new-kind" }], total: 90 })); });
    it("should retain valid rows, total and consumed count while reporting drift", async () => {
      await expect(fetchDestinations()).resolves.toMatchObject({ data: [expect.objectContaining({ id: row.id })], total: 90, received: 2 });
      expect(reportSchemaDrift).toHaveBeenCalledOnce();
    });
  });

  describe("and the envelope is malformed", () => {
    beforeEach(() => { vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ data: "invalid", total: 1 })); });
    it("should reject the unavailable response", async () => { await expect(fetchDestinations()).rejects.toThrow(); });
  });

  it("should reject a signed-out favourites request", async () => {
    await expect(fetchDestinations({ only_favorites: true })).rejects.toThrow("Sign in");
    expect(getJSONWithState).not.toHaveBeenCalled();
  });

  it("should resolve a legacy parcel using the position lookup", async () => {
    await expect(resolveLegacyPlace("1,-2")).resolves.toBe("world-id");
    expect(getJSON).toHaveBeenCalledWith("/places/api/places", expect.objectContaining({ query: { positions: "1,-2", limit: 1 } }));
  });

  it("should reject malformed coordinates without querying the catalogue", async () => {
    await expect(resolveLegacyPlace("1.5,2")).resolves.toBeNull();
    expect(getJSON).not.toHaveBeenCalled();
  });

  describe.each([",", "missing,other.dcl.eth", ""])("and the world name is %j", (name) => {
    it("should answer no world without querying the catalogue", async () => {
      await expect(loadWorldPlace(name)).resolves.toBeNull();
      expect(getJSONWithState).not.toHaveBeenCalled();
    });
  });

  describe("and a world page reads its world by name", () => {
    const world = {
      id: "sample.dcl.eth", title: "Sample", description: null, image: null, owner: "0xabc", world_name: "sample.dcl.eth", contact_name: "Studio",
      base_position: "0,0", categories: ["game"], highlighted: false, highlighted_image: null, user_count: 2, user_visits: 0, favorites: 1, likes: 3,
      like_rate: 1, created_at: null, updated_at: null, settings_version: "1",
    };
    it("should read the worlds catalogue by the lowercase name, as decentraland.org does", async () => {
      vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ ok: true, data: [world], total: 1 }));
      await expect(loadWorldPlace("SAMPLE.dcl.eth")).resolves.toMatchObject({ id: "sample.dcl.eth", title: "Sample", world: true, world_name: "sample.dcl.eth", positions: ["0,0"] });
      expect(getJSONWithState).toHaveBeenCalledWith("/places/api/worlds", expect.objectContaining({ query: { names: "sample.dcl.eth" } }));
    });
    it("should answer no world when the catalogue has none of that name", async () => {
      vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ ok: true, data: [], total: 0 }));
      await expect(loadWorldPlace("missing.dcl.eth")).resolves.toBeNull();
    });
    it("should report a drifted world row instead of showing it", async () => {
      vi.mocked(getJSONWithState).mockResolvedValueOnce(read({ ok: true, data: [{ id: "sample.dcl.eth" }], total: 1 }));
      await expect(loadWorldPlace("sample.dcl.eth")).resolves.toBeNull();
      expect(reportSchemaDrift).toHaveBeenCalledOnce();
    });
  });
});

describe("when hiding unfinished entries from the browse view", () => {
  const quietWorld = (user_count: number | null) => destination({ world: true, world_name: "quiet.dcl.eth", owner: null, contact_name: "SDK", user_count });

  it("should hide a junk World only when its count is known to be empty", () => {
    expect(hiddenFromBrowse(quietWorld(0))).toBe(true);
    expect(hiddenFromBrowse(quietWorld(2))).toBe(false);
    expect(hiddenFromBrowse(quietWorld(null))).toBe(false);
  });

  it("should keep a placeholder-cover World whose count is unknown", () => {
    const cover = { image: null, owner: "0x00000000000000000000000000000000000000aa" };
    expect(hiddenFromBrowse(destination({ ...cover, world: true, user_count: 0 }))).toBe(true);
    expect(hiddenFromBrowse(destination({ ...cover, world: true, user_count: null }))).toBe(false);
  });
});
