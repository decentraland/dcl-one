// The profile reader for the sign-in pages' tests, imported before the page: every account has a named profile unless
// a test says otherwise (`profileStateMock`), so the page's profile check lets it through without the network.
import { afterEach, vi } from "vitest";

import type { profileState } from "./profile";

export const profileStateMock = vi.fn<typeof profileState>(async () => "complete");

vi.mock("./profile", async (original) => ({
  ...(await original<typeof import("./profile")>()),
  profileState: profileStateMock,
}));

afterEach(() => {
  profileStateMock.mockReset();
  profileStateMock.mockImplementation(async () => "complete");
});
