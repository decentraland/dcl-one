// @vitest-environment jsdom
import "../../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";

import { sampleTiles } from "../../land/fixtures";
import LandAtlas from "./LandAtlas";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the owner under the pointer by address, and by name once it rests there", async () => {
  // jsdom has no layout: a 400 px map at the page's corner, with the selected parcel in its middle.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ left: 0, top: 0, right: 400, bottom: 400, width: 400, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect);
  const owner = `0x${"e9".repeat(20)}`;
  const asked: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
      asked.push(ids);
      return new Response(JSON.stringify([{ avatars: [{ ethAddress: owner, userId: owner, name: "Eve", hasClaimedName: true, avatar: {} }] }]));
    }),
  );
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
  const tile = Object.values(sampleTiles())[0]!;
  const here = { ...tile, id: "0,0", x: 0, y: 0, kind: "owned" as const, owner, estateId: null };
  render(
    <MemoryRouter>
      <LandAtlas tiles={{ "0,0": here }} selection={[{ x: 0, y: 0 }]} />
    </MemoryRouter>,
  );
  fireEvent.pointerMove(screen.getByTestId("land-atlas"), { clientX: 200, clientY: 200 });
  expect(screen.getByRole("tooltip")).toHaveTextContent("Owner0xe9e9…e9e9");
  expect(asked).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(500));
  await waitFor(() => expect(screen.getByRole("tooltip")).toHaveTextContent("OwnerEve"));
  expect(asked).toEqual([[owner]]);
});
