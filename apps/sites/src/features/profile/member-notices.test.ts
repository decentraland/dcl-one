import { describe, expect, it } from "vitest";

import { profileCopy } from "@dcl/one-ui";

import { friendshipDone } from "./ProfileMemberActions";

describe("the notices after a friendship write", () => {
  it("keep the English page's text for each action", () => {
    const done = friendshipDone(profileCopy.en.friends.notices);
    expect(done.request("Alice")).toBe("Friend request sent.");
    expect(done.cancel("Alice")).toBe("Friend request cancelled.");
    expect(done.accept("Alice")).toBe("You and Alice are now friends.");
    expect(done.reject("Alice")).toBe("Friend request rejected.");
    expect(done.remove("Alice")).toBe("Alice is no longer your friend.");
    expect(profileCopy.en.friends.notices.friendshipFailed).toBe("The friendship could not be updated. Try again.");
  });

  it("say them in the copy they are given, naming the member", () => {
    const done = friendshipDone(profileCopy.es.friends.notices);
    expect(done.request("Alice")).toBe("Solicitud de amistad enviada.");
    expect(done.accept("Alice")).toContain("Alice");
  });
});

describe("the notices after a block write", () => {
  it("keep the English page's text for blocking, unblocking and each failure", () => {
    const notices = profileCopy.en.friends.notices;
    expect(notices.blocked("Alice")).toBe("Alice has been blocked.");
    expect(notices.unblocked("Alice")).toBe("Alice has been unblocked.");
    expect(notices.blockFailed("Alice")).toBe("Alice could not be blocked. Try again.");
    expect(notices.unblockFailed("Alice")).toBe("Alice could not be unblocked. Try again.");
  });

  it("name the member in every locale", () => {
    for (const copy of Object.values(profileCopy)) {
      const notices = copy.friends.notices;
      for (const text of [notices.blocked, notices.unblocked, notices.blockFailed, notices.unblockFailed]) {
        expect(text("Alice")).toContain("Alice");
      }
    }
  });
});
