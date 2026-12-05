// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setIdentity } from "@/data/lib/auth/session";
import type { AuthIdentity } from "@/data/lib/auth/types";

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  }),
);

const data = vi.hoisted(() => ({
  profileState: vi.fn(),
  registerReferral: vi.fn(),
  markReferralSignedUp: vi.fn(),
  deployProfileFromDefault: vi.fn(),
  subscribeSiteNewsletter: vi.fn(),
  setupCheckpoint: vi.fn(),
}));
vi.mock("@/data/lib/catalyst/social/profile", async (original) => ({
  ...(await original<typeof import("@/data/lib/catalyst/social/profile")>()),
  profileState: data.profileState,
}));
vi.mock("@/data/lib/catalyst/social/referrals", async (original) => ({
  ...(await original<typeof import("@/data/lib/catalyst/social/referrals")>()),
  registerReferral: data.registerReferral,
  markReferralSignedUp: data.markReferralSignedUp,
}));
vi.mock("@/data/lib/catalyst/profile-deploy", async (original) => ({
  ...(await original<typeof import("@/data/lib/catalyst/profile-deploy")>()),
  deployProfileFromDefault: data.deployProfileFromDefault,
}));
vi.mock("@web-core/newsletter", () => ({ subscribeSiteNewsletter: data.subscribeSiteNewsletter }));
const tracker = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/features/auth/telemetry", () => ({
  useAuthTracker: () => (tracker.current ??= { setupCheckpoint: data.setupCheckpoint }),
}));
vi.mock("@/features/wearable-preview/WearablePreview", () => ({
  default: ({ profile }: { profile: string }) => <div data-testid="preview" data-profile={profile} />,
}));

import { DeployAnswerLostError, ProfileExistsError } from "@/data/lib/catalyst/profile-deploy";

import { QuickSetupPage } from "./QuickSetupPage";

const SIGNER = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const REFERRER = `0x${"ab".repeat(20)}`;
const SETUP_SEARCH = `?redirectTo=%2Fdownload&referrer=${REFERRER}`;
const PEER = "https://peer.example.org";
// the sign-in comes back to the setup, whose URL carries the target and the referrer
const LOGIN = `/auth/login?redirectTo=${encodeURIComponent(`/auth/quick-setup${SETUP_SEARCH}`)}`;
const MALE_DEFAULT = /^default(8[1-9]|9\d|1[0-5]\d|160)$/;
const FEMALE_DEFAULT = /^default([1-9]|[1-7]\d|80)$/;

function session(expiration = new Date(Date.now() + 86_400_000).toISOString()): AuthIdentity {
  return {
    signer: SIGNER,
    ephemeral: { address: `0x${"c".repeat(40)}`, privateKey: `0x${"12".repeat(32)}` },
    expiration,
    authChain: [],
  };
}

const replace = vi.fn();

function stubScreen(wide: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
}

beforeEach(() => {
  data.profileState.mockResolvedValue("incomplete");
  data.registerReferral.mockResolvedValue(undefined);
  data.markReferralSignedUp.mockResolvedValue(undefined);
  data.deployProfileFromDefault.mockResolvedValue("bafkreientity");
  data.subscribeSiteNewsletter.mockResolvedValue(undefined);
  replace.mockReset();
  vi.stubGlobal("location", {
    href: `http://localhost:3000/auth/quick-setup${SETUP_SEARCH}`,
    origin: "http://localhost:3000",
    pathname: "/auth/quick-setup",
    search: SETUP_SEARCH,
    hash: "",
    assign: vi.fn(),
    replace,
  });
  localStorage.clear();
  setIdentity(session());
});
afterEach(() => {
  cleanup();
  setIdentity(null);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  tracker.current = null;
});

function open({ referrer = null as string | null, strict = false } = {}) {
  const page = <QuickSetupPage redirectTo="/download" referrer={referrer} daoPeer={PEER} />;
  render(strict ? <StrictMode>{page}</StrictMode> : page);
}

const form = () => screen.findByRole("heading", { name: "Welcome to Decentraland!" });
const username = () => screen.getByRole("textbox", { name: "Username" });
const terms = () => screen.getByRole("checkbox", { name: /Terms of Use/ });
const letsGo = () => screen.getByRole("button", { name: "LET'S GO" });

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>, name = "Ada") {
  await user.type(username(), name);
  await user.click(terms());
  await user.click(letsGo());
}

describe("the profile setup's guard", () => {
  it("sends a visitor without a session to sign in, keeping the target and the referrer", async () => {
    setIdentity(null);
    open({ referrer: REFERRER });
    await waitFor(() => expect(replace).toHaveBeenCalledWith(LOGIN));
    expect(data.profileState).not.toHaveBeenCalled();
  });

  it("goes on for a complete profile, registering nothing", async () => {
    data.profileState.mockResolvedValue("complete");
    open({ referrer: REFERRER });
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/download"));
    expect(data.registerReferral).not.toHaveBeenCalled();
  });

  it("goes on when the profile can't be read, registering nothing", async () => {
    data.profileState.mockResolvedValue("unknown");
    open({ referrer: REFERRER });
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/download"));
    expect(data.registerReferral).not.toHaveBeenCalled();
  });

  it("asks the node's network peer about the account", async () => {
    open();
    await form();
    expect(data.profileState).toHaveBeenCalledWith(SIGNER, expect.objectContaining({ daoPeer: PEER }));
  });

  it("registers the invite, then shows the form", async () => {
    open({ referrer: REFERRER });
    await form();
    expect(data.registerReferral).toHaveBeenCalledWith(expect.objectContaining({ signer: SIGNER }), REFERRER, expect.any(AbortSignal));
  });

  it("registers the invite once under StrictMode", async () => {
    open({ referrer: REFERRER, strict: true });
    await form();
    expect(data.registerReferral).toHaveBeenCalledOnce();
  });

  it("stops checking the account when the page closes", async () => {
    data.profileState.mockReturnValue(new Promise(() => {}));
    open();
    await waitFor(() => expect(data.profileState).toHaveBeenCalled());
    const { signal } = data.profileState.mock.calls[0][1] as { signal: AbortSignal };
    cleanup();
    expect(signal.aborted).toBe(true);
  });
});

describe("the profile setup's form", () => {
  it("keeps the submit disabled for a name with a space", async () => {
    const user = userEvent.setup();
    open();
    await form();
    await user.type(username(), "Ada Lovelace");
    await user.click(terms());
    expect(letsGo()).toBeDisabled();
  });

  it("deploys a body type A default under the name, then shows the account ready", async () => {
    const user = userEvent.setup();
    open();
    await form();
    await fillAndSubmit(user);
    expect(data.deployProfileFromDefault).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Ada", defaultProfile: expect.stringMatching(MALE_DEFAULT), daoPeer: PEER }),
    );
    expect(await screen.findByRole("heading", { name: "Your account is Ready!" })).toBeInTheDocument();
  });

  it("marks the referral signed up once the profile is deployed", async () => {
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    await fillAndSubmit(user);
    await screen.findByRole("heading", { name: "Your account is Ready!" });
    expect(data.markReferralSignedUp).toHaveBeenCalledWith(expect.objectContaining({ signer: SIGNER }));
  });

  it("marks nothing and says why when the deployment fails", async () => {
    data.deployProfileFromDefault.mockRejectedValue(new Error("The name is not valid"));
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    await fillAndSubmit(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("The name is not valid");
    expect(data.markReferralSignedUp).not.toHaveBeenCalled();
    expect(letsGo()).toBeEnabled();
  });

  it("goes on, marking nothing, when the first save finds a named profile", async () => {
    data.deployProfileFromDefault.mockRejectedValue(new ProfileExistsError());
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    await fillAndSubmit(user);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/download"));
    expect(data.markReferralSignedUp).not.toHaveBeenCalled();
  });

  it("counts a named profile a retry finds as the save whose answer was lost, and marks the referral", async () => {
    data.deployProfileFromDefault
      .mockRejectedValueOnce(new DeployAnswerLostError(new Error("The request timed out")))
      .mockRejectedValueOnce(new ProfileExistsError());
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    await fillAndSubmit(user);
    await screen.findByRole("alert");
    await user.click(letsGo());
    await screen.findByRole("heading", { name: "Your account is Ready!" });
    expect(data.markReferralSignedUp).toHaveBeenCalledWith(expect.objectContaining({ signer: SIGNER }));
  });

  it("goes on, marking nothing, when a retry after a refused save finds a named profile", async () => {
    data.deployProfileFromDefault
      .mockRejectedValueOnce(new Error("The content server refused the deployment (400)"))
      .mockRejectedValueOnce(new ProfileExistsError());
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    await fillAndSubmit(user);
    await screen.findByRole("alert");
    await user.click(letsGo());
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/download"));
    expect(data.markReferralSignedUp).not.toHaveBeenCalled();
  });

  it("marks a typed email that is not one and keeps the submit disabled", async () => {
    const user = userEvent.setup();
    open();
    await form();
    const emailField = screen.getByRole("textbox", { name: "Email" });
    expect(emailField).not.toBeInvalid();
    await user.type(emailField, "ada@example");
    await user.type(username(), "Ada");
    await user.click(terms());
    expect(emailField).toBeInvalid();
    expect(emailField).toHaveAccessibleDescription(expect.stringContaining("Enter a valid email address."));
    expect(letsGo()).toBeDisabled();
  });

  it("marks the onboarding checkpoint reached before the invite is registered and completed once the profile is saved", async () => {
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    expect(data.setupCheckpoint.mock.calls).toEqual([["reached"]]);
    expect(data.setupCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(data.registerReferral.mock.invocationCallOrder[0]);
    await fillAndSubmit(user);
    await screen.findByRole("heading", { name: "Your account is Ready!" });
    expect(data.setupCheckpoint.mock.calls).toEqual([["reached"], ["completed"]]);
  });

  it("sends a session that expired meanwhile to sign in instead of deploying", async () => {
    const user = userEvent.setup();
    open({ referrer: REFERRER });
    await form();
    setIdentity(session("2000-01-01T00:00:00.000Z"));
    await fillAndSubmit(user);
    expect(replace).toHaveBeenCalledWith(LOGIN);
    expect(data.deployProfileFromDefault).not.toHaveBeenCalled();
  });

  it("signs up the typed email for the newsletter", async () => {
    const user = userEvent.setup();
    open();
    await form();
    await user.type(screen.getByRole("textbox", { name: "Email" }), "ada@example.org");
    await fillAndSubmit(user);
    await screen.findByRole("heading", { name: "Your account is Ready!" });
    expect(data.subscribeSiteNewsletter).toHaveBeenCalledWith("ada@example.org", "auth", expect.any(AbortSignal));
  });

  it("offers the newsletter for the email the account signed in with", async () => {
    localStorage.setItem("dcl_thirdweb_user_email", "ada@example.org");
    const user = userEvent.setup();
    open();
    await form();
    await user.click(screen.getByRole("checkbox", { name: /Subscribe to newsletter/ }));
    await fillAndSubmit(user);
    await screen.findByRole("heading", { name: "Your account is Ready!" });
    expect(data.subscribeSiteNewsletter).toHaveBeenCalledWith("ada@example.org", "auth", expect.any(AbortSignal));
  });

  it("goes on to the target from the ready screen, replacing the setup", async () => {
    const user = userEvent.setup();
    open();
    await form();
    await fillAndSubmit(user);
    await user.click(await screen.findByRole("button", { name: "Start Exploring" }));
    expect(replace).toHaveBeenCalledWith("/download");
  });
});

describe("the profile setup's preview", () => {
  it("previews a default of the chosen body type on a wide screen", async () => {
    stubScreen(true);
    const user = userEvent.setup();
    open();
    await form();
    expect((await screen.findByTestId("preview")).getAttribute("data-profile")).toMatch(MALE_DEFAULT);
    await user.selectOptions(screen.getByRole("combobox", { name: "Body type" }), "B");
    expect((await screen.findByTestId("preview")).getAttribute("data-profile")).toMatch(FEMALE_DEFAULT);
  });

  it("loads no preview on a narrow screen", async () => {
    stubScreen(false);
    open();
    await form();
    expect(screen.queryByTestId("preview")).toBeNull();
  });
});
