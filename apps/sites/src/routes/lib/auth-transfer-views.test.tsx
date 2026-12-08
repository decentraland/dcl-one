// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, { __vite_plugin_react_preamble_installed__: true });
});

vi.mock("@/data/lib/auth/use-profile-name", () => ({ useProfileIdentity: () => ({ name: null, avatarUrl: null }) }));

import type { TransferReview } from "./auth-transfer";
import { TransferOutcome } from "./auth-transfer-views";

const TIP: TransferReview = {
  kind: "tip",
  amount: "10",
  recipient: "0x00000000000000000000000000000000000000aa",
  chainId: 137,
  place: { name: "Example Plaza", imageUrl: "", location: { kind: "genesis", position: "7,7" } },
  facts: [],
};

afterEach(cleanup);

describe("a tip whose recipient has one place", () => {
  it("says the place names the account as its creator or was deployed by it, never that the account deployed it", () => {
    render(<TransferOutcome review={TIP} outcome="sent" />);
    const details = screen.getByTestId("place-details").textContent ?? "";
    expect(screen.getByTestId("place-location").textContent).toBe("Genesis City 7,7");
    expect(details).toContain("The place shown above names this account as its creator, or was deployed by it.");
    expect(details).not.toContain("This account deployed the place");
    // A named creator is the deployer's claim, so the warning to check the location stays.
    expect(details).toContain("check the location against where you are");
  });
});
