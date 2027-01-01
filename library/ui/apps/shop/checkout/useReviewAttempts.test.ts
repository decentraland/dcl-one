// @vitest-environment jsdom
import "./attempts-setup";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { useSignInTurns } from "./sign-in-turn";
import { useReviewAttempts } from "./useReviewAttempts";

afterEach(cleanup);

describe("a screen's confirmation", () => {
  it.each([
    ["another wallet", ["0xa", "web3", "second"]],
    ["another kind of sign-in", ["0xa", "managed", "first"]],
  ])("ends with the sign-in that gave it: %s with the same account, also once the first is back", (_what, other) => {
    const first = ["0xa", "web3", "first"];
    const view = renderHook(
      ({ by }: { by: string[] }) => {
        useSignInTurns(...by);
        return useReviewAttempts();
      },
      { initialProps: { by: first } },
    );
    const given = view.result.current.begin();
    expect(given.live()).toBe(true);
    view.rerender({ by: other });
    expect(given.live()).toBe(false);
    view.rerender({ by: first });
    expect(given.live()).toBe(false);
    expect(view.result.current.begin().live()).toBe(true);
  });
});
