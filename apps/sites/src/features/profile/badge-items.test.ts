import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { badgeItems } from "./ProfileOverviewScreen";

const BADGE = { id: "explorer", name: "Explorer" };
// At 23:30 UTC, a positive offset can move the date to the next day.
const UNLOCKED_AT = Date.UTC(2026, 2, 3, 23, 30);

describe("badgeItems", () => {
  it("writes the unlock date in English by default", () => {
    expect(badgeItems([{ ...BADGE, unlockedAt: UNLOCKED_AT }])[0]?.unlocked).toBe("Unlocked on Mar 3, 2026");
  });

  it("writes the unlock date in the language it is given, on the UTC day", () => {
    expect(badgeItems([{ ...BADGE, unlockedAt: UNLOCKED_AT }], profileCopy.es)[0]?.unlocked).toBe(
      "Desbloqueada el 3 mar 2026",
    );
  });

  it("leaves a badge with no unlock date without one", () => {
    expect(badgeItems([BADGE], profileCopy.ja)[0]?.unlocked).toBeUndefined();
  });
});
