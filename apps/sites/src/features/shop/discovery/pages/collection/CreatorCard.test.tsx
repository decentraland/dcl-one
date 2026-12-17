// @vitest-environment jsdom
import "../../../test-setup";
// from: shop@2d3bf62:app/src/lib/avatarColor.spec.ts (the display-name vectors)
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getDisplayName } from "@web-core/profile/avatarColor";
import CreatorCard from "./CreatorCard";

describe("the avatar backdrop", () => {
  it("builds the in-world display name", () => {
    expect(getDisplayName("Alice", true, "0x1234abcd")).toBe("Alice");
    expect(getDisplayName("Alice", false, "0x1234abcd")).toBe("Alice#abcd");
    expect(getDisplayName("A🚀l-i.c e", true, null)).toBe("Alice");
    expect(getDisplayName("🚀🚀", false, "0x1234abcd")).toBe("");
  });
});

describe("the collection creator card", () => {
  it("shows the short address, a copy control and a profile link", () => {
    const address = "0x7e56aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa374c";
    render(<CreatorCard address={address} />);
    expect(screen.getByTestId("creator-card-copy")).toHaveAccessibleName("Copy account");
    expect(screen.getByTestId("creator-card-view")).toHaveAttribute("href", `/profile/${address}`);
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["Copied", async () => {}],
    ["Couldn't copy the account", async () => { throw new Error("denied"); }],
  ])("names the copy control for how the copy ended: %s", async (name, writeText) => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    render(<CreatorCard address="0x7e56aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa374c" />);
    await act(async () => fireEvent.click(screen.getByTestId("creator-card-copy")));
    expect(screen.getByTestId("creator-card-copy")).toHaveAccessibleName(name);
  });
});
