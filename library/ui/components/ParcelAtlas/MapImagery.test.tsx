// @vitest-environment jsdom
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MapImagery, useStableImages, type MapImage } from "./MapImagery";
import { InteractiveParcelMap } from "./InteractiveParcelMap";

const image = (key: string, left = 0, top = 0, size = 40): MapImage => ({ key, url: `/tiles/${key}.jpg`, left, top, size });
const shown = (container: HTMLElement) => [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
const settle = (container: HTMLElement, keys: string[], how: "load" | "error" = "load") =>
  act(() => {
    for (const img of container.querySelectorAll("img")) {
      if (keys.some((key) => img.getAttribute("src") === `/tiles/${key}.jpg`)) fireEvent[how](img);
    }
  });

describe("MapImagery", () => {
  it("places each image on the grid in parcels from its top-left corner, slightly past its square", () => {
    const { container } = render(<MapImagery images={[image("a", 34, 68, 17)]} />);
    const img = container.querySelector("img")!;
    // 340 parcels across: 34 parcels is 10%, 17 parcels 5%, and each side reaches 0.02 parcel further
    expect(parseFloat(img.style.left)).toBeCloseTo(((34 - 0.02) / 340) * 100, 6);
    expect(parseFloat(img.style.top)).toBeCloseTo(((68 - 0.02) / 340) * 100, 6);
    expect(parseFloat(img.style.width)).toBeCloseTo(((17 + 0.04) / 340) * 100, 6);
    expect(parseFloat(img.style.height)).toBeCloseTo(((17 + 0.04) / 340) * 100, 6);
    expect(img.getAttribute("alt")).toBe("");
    expect(img.draggable).toBe(false);
  });

  it("keeps the last view's drawn images under the new ones until every new one has loaded or failed", () => {
    const { container, rerender } = render(<MapImagery images={[image("a"), image("b")]} />);
    settle(container, ["a"]);

    // b never drew: only a stays under the new view
    rerender(<MapImagery images={[image("c"), image("d")]} />);
    expect(shown(container)).toEqual(["/tiles/a.jpg", "/tiles/c.jpg", "/tiles/d.jpg"]);

    settle(container, ["c"]);
    expect(shown(container)).toContain("/tiles/a.jpg");
    // a failed image waits for nothing either
    settle(container, ["d"], "error");
    expect(shown(container)).toEqual(["/tiles/c.jpg", "/tiles/d.jpg"]);
  });

  it("keeps the same element for an image that goes from the new view to the kept ones", () => {
    const { container, rerender } = render(<MapImagery images={[image("a")]} />);
    settle(container, ["a"]);
    const a = container.querySelector("img");
    rerender(<MapImagery images={[image("b")]} />);
    expect(container.querySelector('img[src="/tiles/a.jpg"]')).toBe(a);
  });
});

describe("useStableImages", () => {
  it("answers the same array while the keys stay the same, and the new one when they change", () => {
    const first = [image("a"), image("b")];
    const { result, rerender } = renderHook(({ images }) => useStableImages(images), { initialProps: { images: first } });
    rerender({ images: [image("a"), image("b")] });
    expect(result.current).toBe(first);
    const next = [image("b"), image("a")];
    rerender({ images: next });
    expect(result.current).toBe(next);
  });
});

describe("InteractiveParcelMap imagery", () => {
  it("asks the host for the images of the view and lays them over the atlas", () => {
    const imagery = vi.fn(() => [image("a", 170, 170, 40)]);
    const { container } = render(<InteractiveParcelMap tiles={null} mapBase="/map" initialZoom={2} imagery={imagery} />);
    expect(imagery).toHaveBeenCalled();
    const calls = imagery.mock.calls as unknown as [{ center: unknown; zoom: number; nw: unknown; se: unknown }, number][];
    const [viewport, px] = calls[calls.length - 1]!;
    expect(viewport.zoom).toBe(2);
    expect(px).toBeGreaterThan(0);
    const stage = container.querySelector(".shop-landmap__stage")!;
    expect(stage.querySelector('img[src="/tiles/a.jpg"]')).not.toBeNull();
  });

  it("lays no images over a map painted from the tile data", () => {
    const imagery = vi.fn(() => [image("a")]);
    const { container } = render(<InteractiveParcelMap tiles={null} surface="tiles" imagery={imagery} />);
    expect(imagery).not.toHaveBeenCalled();
    expect(container.querySelector('img[src="/tiles/a.jpg"]')).toBeNull();
  });
});
