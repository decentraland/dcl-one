import { RouterContextProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CatalystError } from "@/data/lib/catalyst/client";
import { loadWorldPlace } from "@/data/lib/catalyst/places/destinations";
import { loadPlace } from "@/data/lib/catalyst/places/index.server";
import { loader } from "./places_.$id";

vi.mock("@/data/lib/catalyst/places/index.server", () => ({ loadPlace: vi.fn() }));
vi.mock("@/data/lib/catalyst/places/destinations", () => ({ loadWorldPlace: vi.fn() }));
vi.mock("@/core/lib/telemetry/track", () => ({ track: vi.fn() }));
vi.mock("@/core/lib/telemetry/page-loader", () => ({
  pageLoaderWith: vi.fn(
    async (
      _request: Request,
      _context: unknown,
      _defaults: unknown,
      load: (base: { sid: string }) => Promise<unknown>,
    ) => ({
      sid: "sid-1",
      data: await load({ sid: "sid-1" }),
      wrap: (payload: unknown, init?: { status?: number }) => ({ data: payload, init: { status: init?.status ?? 200 } }),
    }),
  ),
}));

const CANONICAL = "66ef7bd9-3060-4e1a-a6d7-edc8d251e0cb";
// uuid5(NAMESPACE_URL, "34,17"): the id the content-derived catalog minted for that parcel.
const PARCEL_ALIAS = "3ae8c888-1c33-5c77-b82f-ab14bd047f13";

function place(id: string) {
  return { id, title: "New Scene 12", base_position: "34,17", positions: ["34,17"], world: false };
}

function world(name: string) {
  return { id: name, title: "Shroom Zoom", base_position: "0,0", positions: ["0,0"], world: true, world_name: name };
}

async function run(path: string, id: string) {
  return loader({ request: new Request(`https://sites.test${path}`), params: { id }, context: new RouterContextProvider() } as never);
}

beforeEach(() => vi.clearAllMocks());

describe("/places/:id", () => {
  it("serves a place under its own id", async () => {
    vi.mocked(loadPlace).mockResolvedValueOnce(place(CANONICAL) as never);
    const result = (await run(`/places/${CANONICAL}`, CANONICAL)) as unknown as { init: { status: number; headers: Headers }; data: { place: { id: string } } };
    expect(result.init.status).toBe(200);
    expect(result.data.place.id).toBe(CANONICAL);
    expect(result.init.headers.get("Vary")).toBe("User-Agent");
  });

  it("redirects a derive-era parcel id to the canonical place URL, keeping the query", async () => {
    vi.mocked(loadPlace).mockResolvedValueOnce(place(CANONICAL) as never);
    const result = await run(`/places/${PARCEL_ALIAS}?from=open-screen`, PARCEL_ALIAS);
    expect(result).toBeInstanceOf(Response);
    const response = result as Response;
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/places/${CANONICAL}?from=open-screen`);
    expect(loadPlace).toHaveBeenCalledWith(PARCEL_ALIAS, expect.anything());
  });

  it("answers 404 for an id nothing resolves", async () => {
    vi.mocked(loadPlace).mockRejectedValueOnce(new CatalystError("not found", `/api/places/${CANONICAL}`, 404));
    const result = (await run(`/places/${CANONICAL}`, CANONICAL)) as unknown as { init: { status: number }; data: { place: unknown } };
    expect(result.init.status).toBe(404);
    expect(result.data.place).toBeNull();
  });

  it("answers 503 when the places service is unreachable", async () => {
    vi.mocked(loadPlace).mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const result = (await run(`/places/${CANONICAL}`, CANONICAL)) as unknown as { init: { status: number } };
    expect(result.init.status).toBe(503);
  });

  describe("when the id is not a place id", () => {
    it("redirects a World's name to its World page, keeping the query", async () => {
      vi.mocked(loadWorldPlace).mockResolvedValueOnce(world("shroomzoom.dcl.eth") as never);
      const result = await run("/places/shroomzoom.dcl.eth?from=browse", "shroomzoom.dcl.eth");
      expect(result).toBeInstanceOf(Response);
      const response = result as Response;
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe("/places/world/shroomzoom.dcl.eth?from=browse");
      expect(loadPlace).not.toHaveBeenCalled();
    });

    it("redirects a mixed-case World name to the lowercased World page", async () => {
      vi.mocked(loadWorldPlace).mockResolvedValueOnce(world("shroomzoom.dcl.eth") as never);
      const response = (await run("/places/ShroomZoom.dcl.eth", "ShroomZoom.dcl.eth")) as Response;
      expect(response.status).toBe(301);
      expect(response.headers.get("Location")).toBe("/places/world/shroomzoom.dcl.eth");
    });

    it("answers 404 without asking for a place when no World has that name", async () => {
      vi.mocked(loadWorldPlace).mockResolvedValueOnce(null);
      const result = (await run("/places/x", "x")) as unknown as { init: { status: number }; data: { place: unknown } };
      expect(result.init.status).toBe(404);
      expect(result.data.place).toBeNull();
      expect(loadPlace).not.toHaveBeenCalled();
    });

    it("answers 503 when the World lookup is unreachable", async () => {
      vi.mocked(loadWorldPlace).mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      const result = (await run("/places/shroomzoom.dcl.eth", "shroomzoom.dcl.eth")) as unknown as { init: { status: number } };
      expect(result.init.status).toBe(503);
    });
  });
});
