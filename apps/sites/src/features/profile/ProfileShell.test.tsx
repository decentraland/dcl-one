// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshSig$: () => (type: unknown) => type,
    $RefreshReg$: () => {},
  });
});

const auth = vi.hoisted(() => ({ disconnect: vi.fn() }));

vi.mock("@/data/lib/auth/index", () => ({
  useAuth: () => ({ identity: { signer: "0xme" }, disconnect: auth.disconnect }),
}));
vi.mock("../components/chrome/SitesLayout", () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock("./ProfileMemberActions", () => ({ ProfileMemberActions: () => null }));
vi.mock("./ProfileOwnerActions", () => ({
  ProfileFriendsCount: () => null,
  ProfileInviteFriends: () => null,
  ProfileShareOwn: () => null,
}));

import { emptyProfile } from "@/data/lib/catalyst/social/profile";
import { ProfileDialogNavigation } from "./profile-dialog";
import { OVERVIEW_SECTION_HASH, ProfileShell } from "./ProfileShell";
import { profileHref, type ProfileTab } from "./tabs";

const ADDRESS = "0x1111111111111111111111111111111111111111";
const profile = emptyProfile(ADDRESS);
const tabs = (["overview", "places"] as const).map((id) => ({
  id,
  label: id === "overview" ? "Overview" : "Places",
  href: profileHref(ADDRESS, id),
}));

function page(url: string, { active = "overview", own = false }: { active?: string; own?: boolean } = {}) {
  const router = createMemoryRouter(
    [
      {
        path: "*",
        element: (
          <ProfileShell profile={profile} own={own} tabs={tabs} active={active} onTab={() => {}}>
            <p>Body</p>
          </ProfileShell>
        ),
      },
    ],
    { initialEntries: [url] },
  );
  render(<RouterProvider router={router} />);
}

function view() {
  return document.querySelector("[data-mobile-view]")?.getAttribute("data-mobile-view");
}

function menuRow(id: string) {
  return document.querySelector<HTMLAnchorElement>(`[data-menu-row="${id}"]`);
}

/** The dialog's own navigation, as FriendProfile provides it: a tab and the phone's view in state. */
function DialogHost() {
  const [tab, setTab] = useState<ProfileTab>("overview");
  const [mobileView, setMobileView] = useState<"menu" | "section">("menu");
  return (
    <ProfileDialogNavigation.Provider
      value={{
        mobileView,
        showMutual: () => {},
        showMenu: () => setMobileView("menu"),
        selectTab: (next) => {
          setTab(next);
          setMobileView("section");
        },
      }}
    >
      <ProfileShell profile={profile} own={false} tabs={tabs} active={tab} onTab={() => {}}>
        <p>Body of {tab}</p>
      </ProfileShell>
    </ProfileDialogNavigation.Provider>
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("ProfileShell on a phone", () => {
  it("opens on the menu at the profile's root", () => {
    page(profileHref(ADDRESS));
    expect(view()).toBe("menu");
  });

  it("opens Overview from its fragment", () => {
    page(`${profileHref(ADDRESS)}${OVERVIEW_SECTION_HASH}`);
    expect(view()).toBe("section");
  });

  it("opens any other section from its own URL", () => {
    page(profileHref(ADDRESS, "places"), { active: "places" });
    expect(view()).toBe("section");
  });

  it("gives the Overview row the fragment on the page, and a plain link in a dialog", () => {
    page(profileHref(ADDRESS));
    expect(menuRow("overview")?.getAttribute("href")).toBe(`${profileHref(ADDRESS)}${OVERVIEW_SECTION_HASH}`);
    expect(menuRow("places")?.getAttribute("href")).toBe(profileHref(ADDRESS, "places"));
    cleanup();

    const router = createMemoryRouter([{ path: "*", element: <DialogHost /> }]);
    render(<RouterProvider router={router} />);
    expect(menuRow("overview")?.getAttribute("href")).toBe(profileHref(ADDRESS));
  });

  it("shows Logout only to the owner, and it disconnects", async () => {
    const user = userEvent.setup();
    page(profileHref(ADDRESS));
    expect(screen.queryByRole("button", { name: "Logout" })).toBeNull();
    cleanup();

    page(profileHref(ADDRESS), { own: true });
    await user.click(screen.getByRole("button", { name: "Logout" }));
    expect(auth.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe("ProfileShell under dialog navigation", () => {
  it("switches between the menu and a section through selectTab and showMenu, without leaving the page", async () => {
    const user = userEvent.setup();
    const router = createMemoryRouter([{ path: "*", element: <DialogHost /> }], { initialEntries: ["/somewhere"] });
    render(<RouterProvider router={router} />);
    expect(view()).toBe("menu");

    await user.click(menuRow("places")!);
    expect(view()).toBe("section");
    expect(screen.getByText("Body of places")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/somewhere");

    await user.click(screen.getByRole("link", { name: "Places, back to the profile menu" }));
    expect(view()).toBe("menu");
    expect(router.state.location.pathname).toBe("/somewhere");
  });
});
