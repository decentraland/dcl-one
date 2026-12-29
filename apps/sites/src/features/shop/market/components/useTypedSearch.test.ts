// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTypedSearch } from "./useTypedSearch";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("useTypedSearch", () => {
  const search = () => {
    const onChange = vi.fn();
    const hook = renderHook(({ value }) => useTypedSearch(value, onChange), { initialProps: { value: "" } });
    return {
      onChange,
      text: () => hook.result.current[0],
      type: (text: string) => act(() => hook.result.current[1](text)),
      rest: () => act(() => vi.advanceTimersByTime(400)),
      arrives: (value: string) => hook.rerender({ value }),
    };
  };

  it("sends what was typed once it rests, and keeps what is typed until the address has it", () => {
    const s = search();
    s.type("red ");
    s.rest();
    expect(s.onChange.mock.calls).toEqual([["red"]]);
    s.type("red hat");
    s.arrives("red");
    expect(s.text()).toBe("red hat");
    s.rest();
    expect(s.onChange.mock.calls).toEqual([["red"], ["red hat"]]);
  });

  it("gives way to a search changed elsewhere, its own from before included", () => {
    const s = search();
    s.type("red");
    s.rest();
    s.arrives("red");
    s.arrives("");
    expect(s.text()).toBe("");
    s.arrives("red");
    expect(s.text()).toBe("red");
    s.rest();
    expect(s.onChange).toHaveBeenCalledTimes(1);
  });
});
