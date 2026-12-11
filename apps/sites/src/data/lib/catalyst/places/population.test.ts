import { describe, expect, it } from "vitest";

import { countFrom, getJSONWithState, populationState } from "../client";
import { fetchDestinations } from "./destinations";
import { fetchMostActivePlaces } from "./index";
import { apiSource } from "../api";

const WALLET = "0x" + "ab".repeat(20);

const placeRow = (over: Record<string, unknown> = {}) => ({
  id: "scene", title: "Scene", description: null, image: null, owner: WALLET, positions: ["1,2"], base_position: "1,2",
  contact_name: null, created_at: null, updated_at: null, categories: [], highlighted: false, highlighted_image: null,
  ranking: null, sdk: null, creator_address: null, deployed_at: null, world: false, world_name: null, is_private: false,
  disabled: false, disabled_at: null, content_rating: null, likes: 0, dislikes: 0, favorites: 0, like_rate: null,
  like_score: null, user_favorite: false, user_like: false, user_dislike: false, user_count: 0, user_visits: 0,
  textsearch: null, exclude_from_ranking: false, deployment_id: null, hidden: false, deleted: false,
  contact_email: null, disabled_reason: null, world_id: null,
  ...over,
});

function server(state: string | null, rows: unknown[]) {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ ok: true, data: rows, total: rows.length }), {
      status: 200,
      headers: state ? { "x-population-state": state } : {},
    });
  }) as unknown as typeof fetch;
  return { urls, opts: { fetchImpl, base: "https://node.example" } };
}

describe("when reading the population state of a response", () => {
  it("should accept the three states and nothing else", () => {
    const headers = (value: string | null) => new Headers(value ? { "x-population-state": value } : {});
    expect(populationState(headers("fresh"))).toBe("fresh");
    expect(populationState(headers("stale"))).toBe("stale");
    expect(populationState(headers("unavailable"))).toBe("unavailable");
    expect(populationState(headers("other"))).toBeNull();
    expect(populationState(headers(null))).toBeNull();
  });

  it("should hide a count only when the state is unavailable", () => {
    expect(countFrom(0, "unavailable")).toBeNull();
    expect(countFrom(0, "stale")).toBe(0);
    expect(countFrom(0, null)).toBe(0);
    expect(countFrom(null, "fresh")).toBeNull();
  });

  it("should return the state with the body", async () => {
    const { opts } = server("unavailable", []);
    await expect(getJSONWithState("/places/api/places", opts)).resolves.toMatchObject({ population: "unavailable" });
  });
});

describe("when a place list says the population is unavailable", () => {
  it("should show unknown counts for the most active places, never zero", async () => {
    const { opts, urls } = server("unavailable", [placeRow()]);
    const [place] = await fetchMostActivePlaces({}, opts);
    expect(place?.user_count).toBeNull();
    expect(urls[0]).not.toContain("with_connected_users");
  });

  it("should keep the count of a fresh answer, an empty place included", async () => {
    const { opts } = server("fresh", [placeRow({ user_count: 0 }), placeRow({ id: "busy", user_count: 7 })]);
    const places = await fetchMostActivePlaces({}, opts);
    expect(places.map((p) => p.user_count)).toEqual([0, 7]);
  });

  it("should show an unknown count for a place page read", async () => {
    const { opts } = server("unavailable", [placeRow()]);
    const page = await apiSource.fetchPlaces({}, opts);
    expect(page.data[0]?.user_count).toBeNull();
  });
});

describe("when the destinations feed says the population is unavailable", () => {
  it("should read each row's count as unknown and send the real lookup query without a roster request", async () => {
    const row = { ...placeRow(), kind: "place", live: false, live_event_name: null, realms_detail: [] };
    const { opts, urls } = server("unavailable", [row]);
    const page = await fetchDestinations({ ids: "scene", limit: 1 }, opts);
    expect(page.data[0]?.user_count).toBeNull();
    const query = new URL(urls[0]!).searchParams;
    expect(query.get("ids")).toBe("scene");
    expect(query.has("with_connected_users")).toBe(false);
  });
});
