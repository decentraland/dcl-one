import { afterEach, describe, expect, it, vi } from "vitest";

import { withDeadline } from "./deadline";

describe("withDeadline", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("aborts with the caller's signal", () => {
    const caller = new AbortController();
    const signal = withDeadline(60_000, caller.signal);
    caller.abort();
    expect(signal.aborted).toBe(true);
  });

  it("aborts with the caller's signal where AbortSignal.any is missing", () => {
    vi.stubGlobal("AbortSignal", Object.assign(Object.create(AbortSignal), { timeout: AbortSignal.timeout, any: undefined }));
    const caller = new AbortController();
    const signal = withDeadline(60_000, caller.signal);
    expect(signal.aborted).toBe(false);
    caller.abort();
    expect(signal.aborted).toBe(true);
  });
});
