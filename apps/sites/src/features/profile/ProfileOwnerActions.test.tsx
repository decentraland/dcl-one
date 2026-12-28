// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

const net = vi.hoisted(() => ({
  track: vi.fn(),
  count: vi.fn(),
  list: vi.fn(),
  summaries: vi.fn(),
  referralEnabled: true,
  profile: vi.fn(),
}));

vi.mock("@/data/lib/friends/friends", () => ({ fetchFriendsCount: net.count, fetchFriendsPage: net.list }));
vi.mock("@/data/lib/catalyst/social/member-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/data/lib/catalyst/social/member-profiles")>()),
  fetchMemberProfiles: net.summaries,
}));
vi.mock("@/data/lib/auth/index", () => ({ useAuth: () => ({ identity }) }));
vi.mock("@/core/lib/telemetry/track", () => ({ track: net.track }));
vi.mock("./ProfileMemberActions", () => ({ ProfileMemberActions: () => null }));
vi.mock("../wearable-preview/WearablePreview", () => ({ default: () => null }));
vi.mock("./hooks", () => ({
  useProfile: net.profile,
  useProfilePlaces: () => ({ data: { places: [], total: 0 } }),
  useMyFavoritePlaces: () => ({}),
  usePlaceOwners: () => ({}),
  useProfileBadges: () => ({ data: [] }),
  useWornCollectibles: () => ({ data: [] }),
  useProfileFlags: () => ({ data: { referral: net.referralEnabled } }),
}));

import { SitesLocaleContext, type SitesLocale } from "@dcl/one-ui";

import { emptyProfile } from "@/data/lib/catalyst/social/profile";
import { ProfileDialogHost } from "./ProfilePage";
import { ProfileFriendsCount, ProfileInviteFriends, ProfileShareOwn } from "./ProfileOwnerActions";

const ME = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const FIRST = "0x1111111111111111111111111111111111111111";
const NEXT = "0x2222222222222222222222222222222222222222";
const identity = { signer: ME };
const profile = { ...emptyProfile(ME), name: "Alice", hasClaimedName: true };

function show(node: ReactNode, locale?: SitesLocale) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{ path: "*", element: <ProfileDialogHost sid="owner-session">{node}</ProfileDialogHost> }]);
  const page = <QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>;
  render(locale ? <SitesLocaleContext.Provider value={{ locale, onSelect: () => {} }}>{page}</SitesLocaleContext.Provider> : page);
  return router;
}

beforeEach(() => {
  net.referralEnabled = true;
  net.count.mockResolvedValue(21);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("Profile owner's Friends dialog", () => {
  it("reads the signed list only after opening and retries a failed read", async () => {
    const user = userEvent.setup();
    net.list.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ addresses: [], total: 0 });
    show(<ProfileFriendsCount address={ME} />);

    const trigger = await screen.findByRole("button", { name: "21 Friends" });
    expect(net.list).not.toHaveBeenCalled();
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Friends (21)" })).toBeTruthy();
    expect(await screen.findByText("Friends are unavailable right now.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("You don't have any friends yet.")).toBeTruthy();
    expect(net.list.mock.calls[0]?.[0]).toBe(identity);
  });

  it("hydrates each page once and keeps earlier names while the next page loads", async () => {
    const user = userEvent.setup();
    net.list.mockResolvedValueOnce({ addresses: [FIRST], total: 21 }).mockResolvedValueOnce({ addresses: [NEXT], total: 21 });
    net.summaries.mockResolvedValueOnce({ [FIRST]: { name: "Sam" } });
    let finish = (_: Record<string, { name: string }>) => {};
    net.summaries.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    show(<ProfileFriendsCount address={ME} />);

    await user.click(await screen.findByRole("button", { name: "21 Friends" }));
    expect(await screen.findByRole("link", { name: /Sam/ })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(screen.getByRole("link", { name: /Sam/ })).toBeTruthy();
    expect(net.summaries.mock.calls[1]?.[0]).toEqual([NEXT]);
    finish({ [NEXT]: { name: "Lee" } });

    expect(await screen.findByRole("link", { name: /Lee/ })).toBeTruthy();
    expect(net.summaries.mock.calls.map(([addresses]) => addresses)).toEqual([[FIRST], [NEXT]]);
  });

  it("shows a friend's public tabs in the same dialog and restores the filtered list", async () => {
    const user = userEvent.setup();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ data: { ...emptyProfile(FIRST), name: "Sam", bio: "Hello there" } });
    const router = show(<ProfileFriendsCount address={ME} />);
    const outer = router.state.location;
    await user.click(await screen.findByRole("button", { name: "21 Friends" }));
    const row = await screen.findByRole("link", { name: /Sam/ });
    const dialog = screen.getByRole("dialog");
    await user.type(screen.getByPlaceholderText("Search friends"), "Sa");
    await user.click(row);
    expect(await screen.findByText("Hello there", {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toEqual([dialog]);
    expect(screen.queryByRole("link", { name: /Sam/ })).toBeNull();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Overview", "Creations", "Communities", "Places", "Photos",
    ]);
    const places = screen.getByRole("tab", { name: "Places" });
    expect(places.getAttribute("href")).toBe("/profile/" + FIRST + "/places");
    expect(places.hasAttribute("data-discover")).toBe(false);
    const observed = vi.fn();
    document.addEventListener("click", (event) => observed(event.defaultPrevented), { once: true });
    await user.click(places);
    expect(observed).toHaveBeenCalledWith(true);
    expect(net.track).not.toHaveBeenCalledWith("profile_tab_changed", expect.anything(), expect.anything());
    expect(router.state.location).toBe(outer);
    expect(screen.getByText("This member has not registered any places yet.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to friends" }));
    expect(screen.getByDisplayValue("Sa")).toBeTruthy();
    expect(document.activeElement).toBe(row);
  });

  it("lets the member retry a failed read within the same dialog", async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ isError: true, refetch });
    show(<ProfileFriendsCount address={ME} />);
    await user.click(await screen.findByRole("button", { name: "21 Friends" }));
    await user.click(await screen.findByRole("link", { name: /Sam/ }));
    expect(net.profile).toHaveBeenCalledWith(FIRST);
    expect(screen.getByText("This profile could not be loaded.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog", { name: "Sam" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to friends" }));
    expect(screen.getByRole("link", { name: /Sam/ })).toBeTruthy();
  });

  it("names a friend's profile while it loads", async () => {
    const user = userEvent.setup();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ isPending: true });
    show(<ProfileFriendsCount address={ME} />);
    await user.click(await screen.findByRole("button", { name: "21 Friends" }));
    await user.click(await screen.findByRole("link", { name: /Sam/ }));
    expect(screen.getByRole("progressbar", { name: "Loading profile" })).toBeTruthy();
  });

  it("writes a friend's loading profile in the site's language", async () => {
    const user = userEvent.setup();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ isPending: true });
    show(<ProfileFriendsCount address={ME} />, "es");
    await user.click(await screen.findByRole("button", { name: /21/ }));
    await user.click(await screen.findByRole("link", { name: /Sam/ }));
    expect(screen.getByRole("progressbar", { name: "Cargando perfil" })).toBeTruthy();
    expect(screen.queryByRole("progressbar", { name: "Loading profile" })).toBeNull();
  });

  it("writes a friend's failed profile and its retry in the site's language", async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ isError: true, refetch });
    show(<ProfileFriendsCount address={ME} />, "es");
    await user.click(await screen.findByRole("button", { name: /21/ }));
    await user.click(await screen.findByRole("link", { name: /Sam/ }));
    expect(screen.getByRole("alert").textContent).toContain("No se pudo cargar este perfil.");
    expect(screen.queryByText("This profile could not be loaded.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("shows the public profile tabs even if the friend has no avatar yet", async () => {
    const user = userEvent.setup();
    net.list.mockResolvedValue({ addresses: [FIRST], total: 1 });
    net.summaries.mockResolvedValue({ [FIRST]: { name: "Sam" } });
    net.profile.mockReturnValue({ data: null });
    show(<ProfileFriendsCount address={ME} />);
    await user.click(await screen.findByRole("button", { name: "21 Friends" }));
    await user.click(await screen.findByRole("link", { name: /Sam/ }));
    expect(await screen.findByRole("tab", { name: "Overview" })).toBeTruthy();
    expect(screen.getByText("No equipped items yet.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("reads no friends count with another wallet's identity", () => {
    show(<ProfileFriendsCount address={FIRST} />);

    expect(net.count).not.toHaveBeenCalled();
  });
});

describe("Profile owner's invite", () => {
  it("copies the claimed NAME while Referral Rewards is enabled", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    show(<ProfileInviteFriends profile={profile} />);

    await user.click(screen.getByRole("button", { name: "Invite Friends" }));

    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/invite/Alice`);
    expect(await screen.findByRole("button", { name: "Invite Copied" })).toBeTruthy();
  });

  it("hides the invite while Referral Rewards is disabled", () => {
    net.referralEnabled = false;
    show(<ProfileInviteFriends profile={profile} />);

    expect(screen.queryByRole("button", { name: "Invite Friends" })).toBeNull();
  });
});

describe("Profile owner's More actions", () => {
  it("copies the profile's own link from Share profile", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    show(<ProfileShareOwn address={ME} />);

    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getAllByRole("menuitem").map((entry) => entry.textContent)).toEqual(["Share profile"]);
    await user.click(screen.getByRole("menuitem", { name: "Share profile" }));

    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/profile/${ME}`);
    expect(await screen.findByText("Profile link copied")).toBeTruthy();
  });

  it("is not offered on another wallet's profile", () => {
    show(<ProfileShareOwn address={FIRST} />);

    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull();
  });
});
