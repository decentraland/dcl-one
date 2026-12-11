import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./destinations", () => ({ fetchDestinations: vi.fn() }));
vi.mock("../client", async (original) => ({ ...await original<typeof import("../client")>(), getJSON: vi.fn() }));
import { getJSON } from "../client";
import { fetchDestinations } from "./destinations";
import { destination } from "./destination.fixture";
import type { Place } from "../schema";
import { loadLivePlayers } from "./live-players.server";

const world = { world: true, world_name: "Sample.dcl.eth", positions: ["0,0"], base_position: "0,0" } as Place;

describe("when counting the players in a world", () => {
  afterEach(() => vi.resetAllMocks());
  it("should read the world's count from the live data, as decentraland.org does, whatever its observation time", async () => {
    vi.mocked(getJSON).mockResolvedValueOnce({ data: { totalUsers: 9, perWorld: [{ worldName: "sample.dcl.eth", users: 2 }] }, lastUpdated: "2020-01-01T00:00:00.000Z" });
    await expect(loadLivePlayers(world)).resolves.toBe(2);
    expect(getJSON).toHaveBeenCalledWith("/live-data", expect.anything());
  });
  it("should report no count when the live data cannot be read", async () => {
    vi.mocked(getJSON).mockRejectedValueOnce(new Error("offline"));
    await expect(loadLivePlayers(world)).resolves.toBeNull();
  });
});

describe("when counting the players in a Genesis City place", () => {
  afterEach(() => vi.resetAllMocks());
  const place = { id: "scene", world: false, positions: ["1,95", "1,96", "2,95"], base_position: "1,95" } as Place;
  const page = (...data: ReturnType<typeof destination>[]) => ({ data, total: data.length, copy: null });
  it("should read the place's own destinations row and count its user_count", async () => {
    vi.mocked(fetchDestinations).mockResolvedValueOnce(page(destination({ id: "scene", user_count: 7 })));
    await expect(loadLivePlayers(place)).resolves.toBe(7);
    expect(fetchDestinations).toHaveBeenCalledWith({ ids: "scene", limit: 1, with_connected_users: true }, { signal: undefined });
    expect(getJSON).not.toHaveBeenCalled();
  });
  it("should count a multi-parcel scene's whole crowd, wherever its people stand", async () => {
    // the count is the server's for the whole place: no hot scene or base parcel is matched
    vi.mocked(fetchDestinations).mockResolvedValueOnce(page(destination({ id: "scene", positions: place.positions, base_position: "1,95", user_count: 12 })));
    await expect(loadLivePlayers(place)).resolves.toBe(12);
  });
  it("should count zero players in a place the server knows to be empty", async () => {
    vi.mocked(fetchDestinations).mockResolvedValueOnce(page(destination({ id: "scene", user_count: 0, connected_addresses: [] })));
    await expect(loadLivePlayers(place)).resolves.toBe(0);
  });
  it("should report no count when the server could not count (user_count 0 with connected_addresses null)", async () => {
    vi.mocked(fetchDestinations).mockResolvedValueOnce(page(destination({ id: "scene", user_count: 0, connected_addresses: null })));
    await expect(loadLivePlayers(place)).resolves.toBeNull();
  });
  it("should report no count when the feed does not return the place", async () => {
    vi.mocked(fetchDestinations).mockResolvedValueOnce(page(destination({ id: "other", user_count: 5 })));
    await expect(loadLivePlayers(place)).resolves.toBeNull();
  });
  it("should report no count when the destinations cannot be read", async () => {
    vi.mocked(fetchDestinations).mockRejectedValueOnce(new Error("offline"));
    await expect(loadLivePlayers(place)).resolves.toBeNull();
  });
});
