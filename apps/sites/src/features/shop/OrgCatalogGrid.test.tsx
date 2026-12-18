// @vitest-environment jsdom
import "./test-setup";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShopCard } from "@dcl/one-ui";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  [429, true, 1], [429, false, 0], [404, true, 0], [403, true, 0], [undefined, true, 1],
] as const)("bounds thumbnail retries after status %s with retries enabled %s", (status, retry, retries) => {
  vi.useFakeTimers();
  vi.stubGlobal("performance", { now: () => Date.now(), getEntriesByName: () => [{ responseStatus: status }] });
  const { container } = render(<ShopCard name="Hat" image="/api/shop-catalog-media/org/example/thumbnail"
    placeholder="Image unavailable" retryThrottledImage={retry} />);
  for (let n = 0; n <= retries; n++) {
    fireEvent.error(container.querySelector("img")!);
    expect(screen.getByText("Image unavailable")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(3000); });
  }
  expect(container.querySelector("img")).toBeNull();
});
