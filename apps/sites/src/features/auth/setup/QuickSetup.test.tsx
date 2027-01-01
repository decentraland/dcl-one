// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getIdentity } from "@/data/lib/auth/session";
import { readProfile, saveInitialProfile, starterAvatars } from "@/data/lib/catalyst/initial-profile";
import { subscribeSiteNewsletter } from "@web-core/newsletter";
import { profileTarget } from "../login/profile-target";
import QuickSetup from "./QuickSetup";

vi.hoisted(() => {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type,
  });
});
const tracker = vi.hoisted(() => ({ termsAccepted: vi.fn(), avatarSaved: vi.fn() }));
vi.mock("../telemetry", () => ({ useAuthTracker: () => tracker }));
vi.mock("@/data/lib/auth/session", () => ({ getIdentity: vi.fn() }));
vi.mock("@web-core/newsletter", () => ({ subscribeSiteNewsletter: vi.fn() }));
vi.mock("@/data/lib/catalyst/initial-profile", async original => ({
  ...await original<typeof import("@/data/lib/catalyst/initial-profile")>(),
  readProfile: vi.fn(), saveInitialProfile: vi.fn(), starterAvatars: vi.fn(),
}));

const target = "/shop?category=wearables#items";
const replace = vi.fn();
const identity = {
  signer: "0x123", authChain: [], expiration: "2099-01-01T00:00:00Z",
  ephemeral: { address: "0x456", privateKey: "0x12" as const },
};
const starter = { body: "BaseMale", avatar: { bodyShape: "BaseMale", wearables: [] }, image: "/preview.png" };

beforeEach(() => {
  vi.stubGlobal("location", { replace, pathname: "/auth/quick-setup", search: "?redirectTo=%2Fshop" });
  vi.mocked(getIdentity).mockReturnValue(identity);
  vi.mocked(readProfile).mockResolvedValue(null);
  vi.mocked(starterAvatars).mockResolvedValue([starter]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("keeps handoffs intact and preserves a web return path across setup", async () => {
  for (const path of ["/play?realm=abc", "/auth/requests/123", "/auth/mobile"]) {
    expect(await profileTarget(identity, path)).toBe(path);
  }
  expect(readProfile).not.toHaveBeenCalled();
  expect(await profileTarget(identity, target)).toBe("/auth/quick-setup?redirectTo=" + encodeURIComponent(target));
});

it("requires a session on direct entry", async () => {
  vi.mocked(getIdentity).mockReturnValue(null);
  render(<QuickSetup target={target} />);
  expect(replace).toHaveBeenCalledWith("/auth/login?redirectTo=%2Fauth%2Fquick-setup%3FredirectTo%3D%252Fshop");
  expect(readProfile).not.toHaveBeenCalled();
});

it("recovers a failed read without writing over an existing profile", async () => {
  vi.mocked(readProfile).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
    type: "profile", id: "one", pointers: [identity.signer], metadata: { avatars: [{ name: "Sam" }] },
  });
  render(<QuickSetup target={target} />);
  fireEvent.click(await screen.findByText("Check again"));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
  expect(starterAvatars).not.toHaveBeenCalled();
  expect(saveInitialProfile).not.toHaveBeenCalled();
});

it("names each body type and shows an avatar of the chosen one", async () => {
  vi.mocked(starterAvatars).mockResolvedValue([starter, { ...starter, body: "BaseFemale", image: "/feminine.png" }]);
  vi.spyOn(Math, "random").mockReturnValue(0);
  render(<QuickSetup target={target} />);
  fireEvent.click(await screen.findByRole("button", { name: "Body type A" }));
  expect(screen.getByRole("menuitemradio", { name: "Body type A" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Body type B" }));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Body type B" }));
  expect(screen.getByAltText("Your avatar").getAttribute("src")).toBe("/feminine.png");
});

it("requires a valid name and consent before publishing once", async () => {
  render(<QuickSetup target={target} />);
  const field = await screen.findByLabelText("Display name");
  const submit = screen.getByRole("button", { name: "Create profile" }) as HTMLButtonElement;
  fireEvent.change(field, { target: { value: "Ada" } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText(/I agree/));
  fireEvent.change(field, { target: { value: "Ada!" } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(field, { target: { value: "Ada123" } });
  await act(async () => { fireEvent.click(submit); fireEvent.click(submit); });
  expect(saveInitialProfile).toHaveBeenCalledExactlyOnceWith(identity, null, starter, "Ada123");
  expect(subscribeSiteNewsletter).not.toHaveBeenCalled();
  expect(replace).toHaveBeenCalledWith(target);
});

it("reports the accepted terms and the saved avatar once the profile is saved, and neither when it is not", async () => {
  vi.mocked(saveInitialProfile).mockRejectedValueOnce(new Error("timeout"));
  render(<QuickSetup target={target} />);
  fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Ada" } });
  fireEvent.click(screen.getByLabelText(/I agree/));
  fireEvent.click(screen.getByText("Create profile"));
  fireEvent.click(await screen.findByText("Check again"));
  expect(tracker.termsAccepted).not.toHaveBeenCalled();
  expect(tracker.avatarSaved).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText("Create profile"));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
  expect(tracker.termsAccepted).toHaveBeenCalledOnce();
  expect(tracker.avatarSaved).toHaveBeenCalledExactlyOnceWith(starter.avatar);
});

it("keeps the name across a failed publish and separates newsletter failure from profile success", async () => {
  vi.mocked(saveInitialProfile).mockRejectedValueOnce(new Error("timeout"));
  vi.mocked(subscribeSiteNewsletter).mockRejectedValueOnce(new Error("offline"));
  render(<QuickSetup target={target} />);
  fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Ada" } });
  fireEvent.click(screen.getByLabelText(/I agree/));
  fireEvent.click(screen.getByLabelText(/newsletter/));
  fireEvent.change(screen.getByLabelText("Email address"), { target: { value: "ada@example.com" } });
  fireEvent.click(screen.getByText("Create profile"));
  fireEvent.click(await screen.findByText("Check again"));
  expect(await screen.findByDisplayValue("Ada")).toBeTruthy();
  expect(subscribeSiteNewsletter).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Create profile"));
  fireEvent.click(await screen.findByText("Continue"));
  expect(subscribeSiteNewsletter).toHaveBeenCalledExactlyOnceWith("ada@example.com");
  expect(replace).toHaveBeenCalledWith(target);
});

it("allows returning without writing during persistent read failures", async () => {
  vi.mocked(readProfile).mockRejectedValue(new Error("offline"));
  expect(await profileTarget(identity, target)).toBe(target);
  render(<QuickSetup target={target} />);
  fireEvent.click(await screen.findByText("Check again"));
  const exit = await screen.findByRole("link", { name: /Continue without/ });
  expect(exit.getAttribute("href")).toBe(target);
  expect(saveInitialProfile).not.toHaveBeenCalled();
});

it("honors opt-in after retry confirms a deployment without a second write", async () => {
  vi.mocked(saveInitialProfile).mockRejectedValueOnce(new Error("Profile not confirmed"));
  render(<QuickSetup target={target} />);
  fireEvent.change(await screen.findByLabelText("Display name"), { target: { value: "Ada" } });
  fireEvent.click(screen.getByLabelText(/I agree/));
  fireEvent.click(screen.getByLabelText(/newsletter/));
  fireEvent.change(screen.getByLabelText("Email address"), { target: { value: "ada@example.com" } });
  fireEvent.click(screen.getByText("Create profile"));
  vi.mocked(readProfile).mockResolvedValueOnce({
    type: "profile", id: "one", pointers: [identity.signer], metadata: { avatars: [{ name: "Ada" }] },
  });
  fireEvent.click(await screen.findByText("Check again"));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(target));
  expect(subscribeSiteNewsletter).toHaveBeenCalledExactlyOnceWith("ada@example.com");
  expect(saveInitialProfile).toHaveBeenCalledOnce();
});

it("aborts a pending profile read on unmount", () => {
  vi.mocked(readProfile).mockReturnValueOnce(new Promise(() => {}));
  const page = render(<QuickSetup target={target} />);
  const signal = vi.mocked(readProfile).mock.calls[0][1];
  page.unmount();
  expect(signal?.aborted).toBe(true);
});
