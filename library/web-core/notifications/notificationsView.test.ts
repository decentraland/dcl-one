import { describe, expect, it } from "vitest";

import {
  categoryForType,
  humanizeType,
  notificationBody,
  notificationImage,
  notificationLink,
  notificationMillis,
  notificationTitle,
  parseNotificationsLoose,
  relativeTime,
  unreadCount,
  type Notification,
} from "./notificationsView";

const row = (over: Partial<Notification> = {}): Notification => ({
  id: "n1",
  type: "some_new_type",
  address: "0x1111111111111111111111111111111111111111",
  timestamp: 0,
  read: false,
  created_at: "",
  updated_at: "",
  metadata: {},
  ...over,
});

describe("when presenting notification types", () => {
  it("should categorize and label a sale", () => {
    expect(categoryForType("item_sold")).toBe("marketplace");
    expect(humanizeType("item_sold")).toBe("Item Sold");
  });

  it("should use the system category and an empty label for a missing type", () => {
    expect(categoryForType(undefined)).toBe("system");
    expect(humanizeType(undefined)).toBe("");
  });
});

describe("parseNotificationsLoose", () => {
  it("reads a bare array or a { notifications } envelope, newest first, with defaults for loose fields", () => {
    const rows = [
      { id: "a", type: "t", timestamp: "100", metadata: [1] },
      { id: "b", type: "t", timestamp: 300, read: true, address: "0xabc", metadata: { title: "x" } },
    ];
    const expected = [
      { id: "b", type: "t", address: "0xabc", timestamp: 300, read: true, created_at: "", updated_at: "", metadata: { title: "x" } },
      { id: "a", type: "t", address: "", timestamp: 100, read: false, created_at: "", updated_at: "", metadata: {} },
    ];
    expect(parseNotificationsLoose(rows)).toEqual(expected);
    expect(parseNotificationsLoose({ notifications: rows })).toEqual(expected);
  });

  it("drops rows without a string id and type, and anything that is not a list", () => {
    expect(parseNotificationsLoose([null, 1, { id: "", type: "t" }, { id: "x" }, { id: "y", type: 2 }])).toEqual([]);
    expect(parseNotificationsLoose(undefined)).toEqual([]);
    expect(parseNotificationsLoose({ notifications: "no" })).toEqual([]);
  });
});

describe("notificationMillis", () => {
  it("accepts finite numbers and digit strings only", () => {
    expect(notificationMillis(5)).toBe(5);
    expect(notificationMillis("42")).toBe(42);
    expect(notificationMillis(Number.NaN)).toBeNull();
    expect(notificationMillis("4.2")).toBeNull();
    expect(notificationMillis(null)).toBeNull();
  });
});

describe("relativeTime", () => {
  const now = 10 * 24 * 60 * 60 * 1000;
  it.each([
    [now - 30_000, "Just Now"],
    [now + 60_000, "Just Now"],
    [now - 5 * 60_000, "5m"],
    [now - 3 * 60 * 60_000, "3h"],
    [now - 24 * 60 * 60_000, "Yesterday"],
    [now - 3 * 24 * 60 * 60_000, "3d"],
  ])("%d gives %s", (timestamp, label) => {
    expect(relativeTime(timestamp, now)).toBe(label);
  });
});

describe("the row view", () => {
  it("prefers the server's title and description, else humanizes the type", () => {
    expect(notificationTitle(row({ metadata: { title: "Hello", description: "World" } }))).toBe("Hello");
    expect(notificationBody(row({ metadata: { title: "Hello", description: "World" } }))).toBe("World");
    expect(notificationTitle(row({ metadata: { title: "  " } }))).toBe("Some New Type");
    expect(notificationBody(row())).toBe("");
    expect(notificationTitle(null)).toBe("");
  });

  it("keeps only http(s) and same-site path links", () => {
    expect(notificationLink(row({ metadata: { link: "https://decentraland.org/x" } }))).toBe("https://decentraland.org/x");
    expect(notificationLink(row({ metadata: { link: "/shop/item/1?x=2" } }))).toBe("/shop/item/1?x=2");
    expect(notificationLink(row({ metadata: { link: "//evil.example/x" } }))).toBeNull();
    expect(notificationLink(row({ metadata: { link: "javascript:alert(1)" } }))).toBeNull();
    expect(notificationLink(row())).toBeNull();
  });

  it("leads a streaming notification to its scene, by its url", () => {
    const type = "streaming_key_expired";
    const url = "https://decentraland.org/jump/?position=5,6";
    expect(notificationLink(row({ type, metadata: { url } }))).toBe(url);
    expect(notificationLink(row({ type, metadata: { url: "javascript:alert(1)" } }))).toBeNull();
    expect(notificationLink(row({ type, metadata: { url, link: "/social" } }))).toBe("/social");
    expect(notificationLink(row({ metadata: { url } }))).toBeNull();
    const updated = (isWorld: boolean) => notificationLink(row({ type: "streaming_place_updated", metadata: { url, isWorld } }));
    expect(updated(false)).toBe(url);
    // The World's scene is gone, so its link would lead nowhere.
    expect(updated(true)).toBeNull();
    const worlds = "https://decentraland.org/builder/worlds?tab=dcl";
    expect(notificationLink(row({ type: "worlds_missing_resources", metadata: { url: worlds } }))).toBeNull();
  });

  it("leads a referral to the referrer's rewards, whatever its url", () => {
    const address = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";
    const url = `https://decentraland.org/accounts/${address}/referral`;
    for (const type of ["referral_new_tier_reached", "referral_invited_users_accepted"]) {
      expect(notificationLink(row({ type, metadata: { address, url } }))).toBe(
        `/profile/${address.toLowerCase()}/referral-rewards`,
      );
      expect(notificationLink(row({ type, metadata: { url } }))).toBeNull();
    }
  });

  it("says who sent a tip or a gift, and how much", () => {
    const senderAddress = "0x1234567890123456789012345678901234567890";
    const tip = (metadata: Record<string, unknown>) => notificationBody(row({ type: "tip_received", metadata }));
    expect(tip({ amount: "166.666", senderAddress })).toBe(
      "0x1234\u{2026}7890 sent you a tip of 166.67 MANA for one of your scenes!",
    );
    expect(tip({})).toBe("Someone sent you a tip for one of your scenes!");
    const gift = row({ type: "transfer_received", metadata: { senderAddress } });
    expect(notificationTitle(gift)).toBe("Gift received");
    expect(notificationBody(gift)).toBe("0x1234\u{2026}7890 sent you something! It's on its way to your Backpack.");
  });

  it("says why an account was banned and until when", () => {
    const body = (type: string, metadata: Record<string, unknown>) => notificationBody(row({ type, metadata }));
    expect(notificationTitle(row({ type: "banned" }))).toBe("You Have Been Banned");
    expect(
      body("banned", { reason: "Spam.", expiresAt: "2027-01-05T23:30:00.000Z", customMessage: "See the rules." }),
    ).toBe("Reason: Spam. Until January 5, 2027. See the rules. Contact Support for more information.");
    expect(body("banned", { reason: "Spam", expiresAt: Date.UTC(2027, 0, 5) })).toBe(
      "Reason: Spam. Until January 5, 2027. Contact Support for more information.",
    );
    expect(body("banned", { reason: "Spam!", customMessage: "See the rules" })).toBe(
      "Reason: Spam! See the rules. Contact Support for more information.",
    );
    for (const expiresAt of [null, undefined, "soon"]) {
      expect(body("banned", { reason: "Spam", expiresAt })).toBe("Reason: Spam. Contact Support for more information.");
    }
    expect(body("ban_warning", { reason: "Spam" })).toBe(
      "Your account has been flagged. Reason: Spam. Contact Support for more information.",
    );
    expect(body("ban_lifted", {})).toBe("Your ban has been lifted, and your account is now active again.");
  });

  it("names the place of a scene ban", () => {
    const ban = row({ type: "user_banned_from_scene", metadata: { placeTitle: "Genesis Plaza" } });
    expect(notificationTitle(ban)).toBe("Genesis Plaza");
    expect(notificationBody(ban)).toBe("Your access to this scene has been restricted by scene admins.");
    expect(notificationTitle(row({ type: "user_unbanned_from_scene" }))).toBe("Scene Access Restored");
  });

  it("leads a friend request to its sender's profile", () => {
    const request = (metadata: Record<string, unknown>) =>
      notificationLink(row({ type: "social_service_friendship_request", metadata }));
    const sender = "0xAbCdEf0123456789abcdef0123456789ABCDEF01";
    expect(request({ sender: { address: sender } })).toBe(`/profile/${sender.toLowerCase()}`);
    expect(request({ sender: { address: sender }, link: "/social" })).toBe("/social");
    expect(request({ sender: { address: "0x123" } })).toBeNull();
    expect(request({ sender: null })).toBeNull();
    expect(request({})).toBeNull();
    // Only the request names someone to answer; an accepted one keeps no link.
    expect(
      notificationLink(row({ type: "social_service_friendship_accepted", metadata: { sender: { address: sender } } })),
    ).toBeNull();
  });

  it("takes the first non-blank image field in order", () => {
    expect(notificationImage(row({ metadata: { image: "i", thumbnailUrl: "t", badgeImageUrl: " " } }))).toBe("t");
    expect(notificationImage(row())).toBeNull();
  });

  it("counts unread rows", () => {
    expect(unreadCount([row(), row({ read: true }), row()])).toBe(2);
    expect(unreadCount(null)).toBe(0);
  });
});
