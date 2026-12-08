import { afterEach, describe, expect, it, vi } from "vitest";

import { readSatelliteManifest, satelliteImages, tileImage, viewRect } from "./satelliteImagery";

const manifest = new Map([
  ["2,6", "2026-11-09-143044"],
  ["3,3", "2026-11-12-notch"],
]);
const BASE = "/satellite-maps";

afterEach(() => vi.unstubAllGlobals());

describe("viewRect", () => {
  it("turns a view's corner parcels into explorer-core's parcel space, where parcel x spans [x - 1, x]", () => {
    expect(viewRect({ center: { x: 0, y: 0 }, zoom: 3, nw: { x: -10, y: 5 }, se: { x: 10, y: -5 } })).toEqual({ xMin: -11, xMax: 10, yMin: -6, yMax: 5 });
  });
});

describe("tileImage", () => {
  it("puts a tile on the Shop's grid with its top-left parcel in its top-left cell", () => {
    // level 7 tile (46, 104) begins at parcel (-37, -108), which is cell (133, 277) of the grid from (-170, 169)
    expect(tileImage(manifest, BASE, { level: 7, i: 46, j: 104 })).toEqual({
      key: "7/46,104",
      url: "/satellite-maps/sections/2%2C6/2026-11-09-143044/7/46%2C104.jpg",
      left: 133,
      top: 277,
      size: 2.5,
    });
    // the grid's first level-3 tile covers parcels -152..-113 west to east and 152..113 north to south
    expect(tileImage(new Map([["0,0", "v"]]), BASE, { level: 3, i: 0, j: 0 })).toMatchObject({ left: 18, top: 17, size: 40 });
  });

  it("has no image for a section the manifest does not list", () => {
    expect(tileImage(manifest, BASE, { level: 3, i: 7, j: 7 })).toBeNull();
  });
});

describe("satelliteImages", () => {
  const view = { center: { x: -36, y: -108 }, zoom: 10, nw: { x: -60, y: -96 }, se: { x: -12, y: -120 } };

  it("lists every level-3 tile in view first, then the sharper level the view asks for", () => {
    const images = satelliteImages(manifest, BASE, view, 20);
    const levels = images.map((image) => Number(image.key.split("/")[0]));
    const firstDetail = levels.findIndex((level) => level > 3);
    expect(firstDetail).toBeGreaterThan(0);
    expect(levels.slice(0, firstDetail).every((level) => level === 3)).toBe(true);
    expect(levels.slice(firstDetail).every((level) => level === levels[firstDetail])).toBe(true);
    // asked one level sharper than 20 device px per parcel matches exactly (level 3 at 25.6)
    expect(levels[firstDetail]).toBe(4);
  });

  it("asks for the level-3 tiles only when they are sharp enough, and skips sections with no capture", () => {
    const images = satelliteImages(manifest, BASE, view, 4);
    expect(images.every((image) => image.key.startsWith("3/"))).toBe(true);
    expect(images.every((image) => image.url.includes("/sections/2%2C6/"))).toBe(true);
    expect(satelliteImages(new Map(), BASE, view, 20)).toEqual([]);
  });

  it("covers a whole-city view with the 64 level-3 tiles, not only those nearest its centre", () => {
    const all = new Map(Array.from({ length: 64 }, (_, n) => [`${n % 8},${Math.floor(n / 8)}`, "v"] as const));
    const city = { center: { x: 0, y: 0 }, zoom: 1, nw: { x: -170, y: 169 }, se: { x: 169, y: -170 } };
    expect(satelliteImages(all, BASE, city, 2)).toHaveLength(64);
  });
});

describe("readSatelliteManifest", () => {
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("reads the sections the node serves", async () => {
    answer(200, { sections: { "2,6": "2026-11-09-143044" } });
    expect(await readSatelliteManifest(BASE)).toEqual(new Map([["2,6", "2026-11-09-143044"]]));
    expect(fetch).toHaveBeenCalledWith("/satellite-maps/manifest.json", expect.anything());
  });

  it("is null when the node serves no satellite tiles", async () => {
    answer(404, "satellite map tiles off on this node");
    expect(await readSatelliteManifest(BASE)).toBeNull();
    answer(200, { sections: {} });
    expect(await readSatelliteManifest(BASE)).toBeNull();
  });
});
