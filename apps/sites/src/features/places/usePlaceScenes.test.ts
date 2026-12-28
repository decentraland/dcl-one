// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { WorldScene } from "@/data/lib/catalyst/places/world-scenes";

import { usePlaceScenes } from "./usePlaceScenes";

const world = "sample.dcl.eth";
const playBase = "https://play.example/app/";
const entry = `${playBase}?realm=${world}`;
const scenes: WorldScene[] = [
  { entityId: "lobby", title: "Lobby", base: "0,0" },
  { entityId: "arena", title: "Arena", base: "4,-5" },
];

afterEach(cleanup);

describe("when a world offers multiple scenes", () => {
  it("should show the scene targeted by the entry link even when it is listed second", () => {
    const href = "/play/?realm=sample.dcl.eth&position=4%2C-5#start";
    const { result } = renderHook(() => usePlaceScenes({ world, scenes, entryHref: href, playBase: "/play/" }));
    expect(result.current.scenePicker.value).toBe("arena");
    expect(result.current.scenePicker.options).toEqual([
      { value: "lobby", label: "Lobby (0,0)" },
      { value: "arena", label: "Arena (4,-5)" },
    ]);
    expect(result.current.jumpHref).toBe(href);
  });

  it("uses the supplied name for a separate world entry without changing its link", () => {
    const { result } = renderHook(() =>
      usePlaceScenes({ world, scenes, entryHref: entry, worldEntryLabel: "Entrada del World" }),
    );
    expect(result.current.scenePicker.options[0]).toEqual({ value: "", label: "Entrada del World" });
    expect(result.current.jumpHref).toBe(entry);
  });

  it.each([entry, `${entry}&position=7%2C8`])("should keep %s as a separate destination", (href) => {
    const { result } = renderHook(() => usePlaceScenes({ world, scenes, entryHref: href, playBase }));
    expect(result.current.scenePicker.options[0]).toEqual({ value: "", label: "World entry" });
    expect(result.current.scenePicker.value).toBe("");
    expect(result.current.jumpHref).toBe(href);

    act(() => result.current.scenePicker.onChange("lobby"));
    expect(result.current.scenePicker.value).toBe("lobby");
    expect(result.current.jumpHref).toBe(`${entry}&position=0%2C0`);

    act(() => result.current.scenePicker.onChange(""));
    expect(result.current.jumpHref).toBe(href);
  });

  it("should keep the entry link while scenes are unavailable and match it when the list arrives", () => {
    const href = `${entry}&position=4%2C-5`;
    const { result, rerender } = renderHook(
      (rows: WorldScene[]) => usePlaceScenes({ world, scenes: rows, entryHref: href, playBase }),
      { initialProps: [] as WorldScene[] },
    );
    expect(result.current.scenePicker.options).toEqual([]);
    expect(result.current.scenePicker.value).toBe("");
    expect(result.current.jumpHref).toBe(href);

    rerender(scenes);
    expect(result.current.scenePicker.value).toBe("arena");
    expect(result.current.jumpHref).toBe(href);
  });

  it("should not add a second option when only one scene exists", () => {
    const { result } = renderHook(() => usePlaceScenes({ world, scenes: scenes.slice(0, 1), entryHref: entry, playBase }));
    expect(result.current.scenePicker.options).toHaveLength(1);
    expect(result.current.jumpHref).toBe(entry);
  });
});

describe("when a scene has been selected", () => {
  const href = `${entry}&position=0%2C0`;

  it("should fall back to the entry while the list is empty and recover the selection when it returns", () => {
    const { result, rerender } = renderHook(
      (rows: WorldScene[]) => usePlaceScenes({ world, scenes: rows, entryHref: href, playBase }),
      { initialProps: scenes },
    );
    act(() => result.current.scenePicker.onChange("arena"));
    expect(result.current.jumpHref).toBe(`${entry}&position=4%2C-5`);

    rerender([]);
    expect(result.current.scenePicker.options).toEqual([]);
    expect(result.current.scenePicker.value).toBe("");
    expect(result.current.jumpHref).toBe(href);

    rerender(scenes);
    expect(result.current.scenePicker.value).toBe("arena");
    expect(result.current.jumpHref).toBe(`${entry}&position=4%2C-5`);
  });

  it("should use the next world's entry even if both worlds list the selected entity", () => {
    const { result, rerender } = renderHook(
      (name: string) => usePlaceScenes({ world: name, scenes, entryHref: `${playBase}?realm=${name}&position=0%2C0`, playBase }),
      { initialProps: world },
    );
    act(() => result.current.scenePicker.onChange("arena"));
    expect(result.current.scenePicker.value).toBe("arena");

    rerender("other.dcl.eth");
    expect(result.current.scenePicker.value).toBe("lobby");
    expect(result.current.jumpHref).toBe(`${playBase}?realm=other.dcl.eth&position=0%2C0`);
  });

  it("should keep the selection if only the world's casing changes", () => {
    const { result, rerender } = renderHook(
      (name: string) => usePlaceScenes({ world: name, scenes, entryHref: href, playBase }),
      { initialProps: world },
    );
    act(() => result.current.scenePicker.onChange("arena"));

    rerender(world.toUpperCase());
    expect(result.current.scenePicker.value).toBe("arena");
    expect(result.current.jumpHref).toBe(`${playBase}?realm=${world.toUpperCase()}&position=4%2C-5`);
  });
});
