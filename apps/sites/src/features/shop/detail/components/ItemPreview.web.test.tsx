// @vitest-environment jsdom
import "../../test-setup";
// The item preview on the web: the Bevy avatar preview Sites serves, mounted once with its final avatar, told later changes
// in place, with wearable-preview's Unity only as a flagged fallback after Bevy failed, and trusted only for messages its
// own frame sends.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { CatalogItem } from "@shop/discovery/lib/catalogItem";
import { invalidateShopQueries, primeShopQuery } from "@shop/discovery/queryCache";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetMeasuredLinkForTests } from "../lib/previewDevice";
import ItemPreview from "./ItemPreview";

const PREVIEW = "https://wearable-preview.decentraland.org";
const ACCOUNT = "0x1111111111111111111111111111111111111111";
const MALE = "urn:decentraland:off-chain:base-avatars:BaseMale";
const FEMALE = "urn:decentraland:off-chain:base-avatars:BaseFemale";
const URN = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:0";

const env = vi.hoisted(() => ({
  account: null as string | null,
  device: "full" as "full" | "lite" | "none",
  profile: null as null | ((profile: unknown) => void),
  // Only the link left to decide: the device reads optimistic until the probe answers, which it never does here.
  linkUndecided: false,
  probes: 0,
}));

vi.mock("@dcl/one-ui/apps/shop/wallet-account", async (original) => ({ ...await original<typeof import("@dcl/one-ui/apps/shop/wallet-account")>(), useShopWallet: () => ({ account: env.account }) }));
vi.mock("../lib/pickRenderer", () => ({
  pickRenderer: (measuredMbps: number | null = null) =>
    env.device === "none"
      ? { renderer: "lite", reason: "no-webgl" }
      : env.linkUndecided && measuredMbps === null
        ? { renderer: "full", reason: "optimistic-default" }
        : { renderer: env.device, reason: env.device === "full" ? "connection-ok" : "mobile" },
}));
vi.mock("@web-core/connection-speed", () => ({
  measureDownlinkMbps: () => {
    env.probes += 1;
    return new Promise(() => {});
  },
}));
vi.mock("@web-core/catalyst/profile", () => ({
  fetchProfile: () => new Promise((resolve) => (env.profile = resolve)),
}));
vi.mock("@/features/wearable-preview/WearablePreview", () => ({
  default: () => {
    throw new Error("the web page must not draw the three.js scene");
  },
}));

const item = (over: Partial<CatalogItem> = {}) =>
  ({ id: "item-0", urn: URN, name: "Hoodie", category: "wearable", wearableCategory: "upper_body", thumbnail: "https://thumbs.example/hoodie.png", ...over }) as unknown as CatalogItem;

const frame = () => screen.queryByTitle("3D preview") as HTMLIFrameElement | null;
const params = () => new URL(frame()!.src).searchParams;
const thumb = () => screen.queryByRole("img", { name: "Hoodie" });

function fromPreview(data: unknown, source: Window | null = frame()!.contentWindow, origin = PREVIEW) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source, origin }));
  });
}

const fromBevy = (data: unknown) => fromPreview(data, frame()!.contentWindow, window.location.origin);
const bevyFails = () => fromBevy({ type: "error", payload: { message: "renderer failed to start" } });
const bevyDraws = () => fromBevy({ type: "load", payload: { renderer: "bevy" } });

function mountsBevy() {
  expect(frame()!.src.startsWith(`${window.location.origin}/avatar-preview/?`)).toBe(true);
  expect(params().has("unity")).toBe(false);
}

function mountsUnity() {
  expect(frame()!.src.startsWith(`${PREVIEW}/?`)).toBe(true);
  expect(params().get("unity")).toBe("true");
}

function flag(unity: boolean) {
  primeRemoteFlags({ "dapps-unity-wearable-preview": unity });
}

beforeEach(() => {
  env.account = null;
  env.device = "full";
  env.profile = null;
  env.linkUndecided = false;
  env.probes = 0;
  resetMeasuredLinkForTests();
  invalidateShopQueries();
  flag(true);
});
afterEach(() => {
  cleanup();
  primeRemoteFlags(null);
  vi.unstubAllGlobals();
});

describe("what the iframe mounts with", () => {
  test("a signed-out shopper sees the item worn by a default avatar, through Bevy, under the thumbnail until it draws", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    mountsBevy();
    expect(params().getAll("urn")).toEqual([URN]);
    expect(params().get("profile")).toBe("default");
    expect(params().get("bodyShape")).toBe(MALE);
    expect(params().get("type")).toBe("avatar");
    expect(params().get("emote")).toBe("fashion");
    expect(params().get("disableBackground")).toBe("true");
    expect(params().get("mode")).toBe("marketplace");
    expect(thumb()).not.toBeNull();

    bevyDraws();
    expect(thumb()).toBeNull();
    // Bevy draws its own view and emote controls.
    expect(screen.queryByTestId("preview-toggle")).toBeNull();
  });

  test("a lighter device asks for Bevy too, whatever the flag says", () => {
    flag(false);
    env.device = "lite";
    render(<ItemPreview item={item()} />);
    mountsBevy();
  });

  test("a signed-in shopper waits for their profile, then sees the item on their own avatar", async () => {
    env.account = ACCOUNT;
    render(<ItemPreview item={item()} renderer="full" />);
    expect(frame()).toBeNull();
    await act(async () => {
      await vi.waitFor(() => expect(env.profile).not.toBeNull());
      env.profile!({ avatar: { bodyShape: FEMALE, wearables: [] } });
    });
    expect(params().get("profile")).toBe(ACCOUNT);
    expect(params().has("bodyShape")).toBe(false);
  });

  test("an avatar whose body cannot wear the item gives way to a default one, with a note", async () => {
    env.account = ACCOUNT;
    render(<ItemPreview item={item({ gender: "male" } as Partial<CatalogItem>)} renderer="full" />);
    await act(async () => {
      await vi.waitFor(() => expect(env.profile).not.toBeNull());
      env.profile!({ avatar: { bodyShape: FEMALE, wearables: [] } });
    });
    expect(params().get("profile")).toBe("default");
    expect(params().get("bodyShape")).toBe(MALE);
    expect(screen.getByTestId("shape-note")).toBeTruthy();
  });

  test("a testnet item goes to the same Bevy page, told to read testnet", () => {
    render(<ItemPreview item={item({ urn: "urn:decentraland:amoy:collections-v2:0xabc:0" })} renderer="full" />);
    mountsBevy();
    expect(params().get("env")).toBe("dev");
  });

  test("a flags file that cannot be read does not hold Bevy back", () => {
    primeRemoteFlags(null);
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    render(<ItemPreview item={item()} renderer="full" />);
    mountsBevy();
  });

  test("while the link probe runs, Bevy mounts at once: the probe only decides the fallback", () => {
    env.linkUndecided = true;
    render(<ItemPreview item={item()} />);
    expect(env.probes).toBe(1);
    mountsBevy();
    expect(thumb()).not.toBeNull();
  });

  test("a NAME, which has no preview, never pays for the link probe", () => {
    env.linkUndecided = true;
    render(<ItemPreview item={item({ category: "ens" } as Partial<CatalogItem>)} />);
    expect(env.probes).toBe(0);
    expect(frame()).toBeNull();
  });

  test("a NAME, which has no image, shows its art in the preview's place", () => {
    render(<ItemPreview item={item({ category: "ens", name: "jedinotaur", thumbnail: "" } as Partial<CatalogItem>)} />);
    const art = screen.getByRole("img", { name: "jedinotaur.dcl.eth" });
    expect(art).toHaveTextContent(/^jedinotaurDCL\.ETH$/);
    expect(art.getAttribute("style")).toContain("linear-gradient");
    expect(frame()).toBeNull();
    expect(screen.queryByTestId("show-3d")).toBeNull();
  });

  test("without WebGL nothing mounts, and the thumbnail shows with no Show 3D button", () => {
    env.device = "none";
    render(<ItemPreview item={item()} />);
    expect(frame()).toBeNull();
    expect(thumb()).not.toBeNull();
    expect(screen.queryByTestId("show-3d")).toBeNull();
  });

  test("an emote plays on the avatar under Bevy with no view type and no zoom that would hide Bevy's controls", () => {
    render(<ItemPreview item={item({ category: "emote" } as Partial<CatalogItem>)} renderer="full" />);
    expect(params().has("type")).toBe(false);
    expect(params().has("emote")).toBe(false);
    for (const hides of ["wheelZoom", "wheelStart", "zoom", "hideControls", "camera", "showThumbnailBoundaries"]) expect(params().has(hides)).toBe(false);
    bevyDraws();
    expect(screen.queryByRole("button", { name: "Play emote" })).toBeNull();
  });
});

describe("when Bevy fails", () => {
  test("a full device with the flag on mounts Unity in a new iframe, under the thumbnail", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    mountsUnity();
    expect(params().get("mode")).toBe("marketplace");
    expect(thumb()).not.toBeNull();
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(thumb()).toBeNull();
  });

  test("an error after Bevy drew does the same as one before it", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    fromBevy({ type: "ready" });
    bevyDraws();
    expect(thumb()).toBeNull();
    bevyFails();
    mountsUnity();
    expect(thumb()).not.toBeNull();
  });

  test("with the flag off the thumbnail stays with the unavailable note and no frame is mounted", () => {
    flag(false);
    render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    expect(frame()).toBeNull();
    expect(thumb()).not.toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  test("on a lighter device the thumbnail stays with the unavailable note and no frame is mounted", () => {
    env.device = "lite";
    render(<ItemPreview item={item()} />);
    bevyFails();
    expect(frame()).toBeNull();
    expect(thumb()).not.toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  test("while the flag is not read yet nothing is mounted, and a flags file that cannot be read leaves the thumbnail", async () => {
    primeRemoteFlags(null);
    vi.stubGlobal("fetch", vi.fn(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("flags down")), 0))));
    render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    expect(frame()).toBeNull();
    expect(thumb()).not.toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    await vi.waitFor(() => expect(screen.getByRole("status")).toBeTruthy());
    expect(frame()).toBeNull();
  });

  test("Bevy that neither draws nor fails within 45 seconds counts as a failure", () => {
    vi.useFakeTimers();
    try {
      render(<ItemPreview item={item()} renderer="full" />);
      mountsBevy();
      fromBevy({ type: "ready" });
      act(() => vi.advanceTimersByTime(45_000));
      mountsUnity();
      expect(thumb()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("Bevy silent for 45 seconds on a light device leaves the thumbnail and never mounts Unity", () => {
    vi.useFakeTimers();
    try {
      env.device = "lite";
      render(<ItemPreview item={item()} />);
      mountsBevy();
      act(() => vi.advanceTimersByTime(45_000));
      expect(frame()).toBeNull();
      expect(thumb()).not.toBeNull();
      expect(screen.getByRole("status")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  test("Unity failing too leaves the thumbnail with the unavailable note", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    fromPreview({ type: "error", payload: { message: "unity failed" } });
    expect(frame()).toBeNull();
    expect(thumb()).not.toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  test("Unity that neither draws nor fails within 45 seconds leaves the thumbnail too", () => {
    vi.useFakeTimers();
    try {
      render(<ItemPreview item={item()} renderer="full" />);
      bevyFails();
      mountsUnity();
      act(() => vi.advanceTimersByTime(45_000));
      expect(frame()).toBeNull();
      expect(thumb()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a new item starts over: avatar view, and Bevy tried again after the last item fell back", () => {
    const view = render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    mountsUnity();

    const next = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:1";
    view.rerender(<ItemPreview item={item({ id: "item-1", urn: next })} renderer="full" />);
    mountsBevy();
    expect(params().get("type")).toBe("avatar");
  });

  test("an item change after Bevy failed on a light device mounts Bevy again", () => {
    env.device = "lite";
    const view = render(<ItemPreview item={item()} />);
    bevyFails();
    expect(frame()).toBeNull();
    const next = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:1";
    view.rerender(<ItemPreview item={item({ id: "item-1", urn: next })} />);
    mountsBevy();
  });

  test("under Unity a drawn frame that boots again shows the thumbnail until its replacement draws", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    bevyFails();
    fromPreview({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(thumb()).toBeNull();
    const first = frame()!.contentWindow;

    fromPreview({ type: "ready" });
    expect(frame()!.contentWindow).not.toBe(first);
    expect(thumb()).not.toBeNull();
    fromPreview({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(thumb()).toBeNull();
  });
});

describe("talking to the iframe", () => {
  test("signing in with the preview open mounts a new frame for the shopper, covered until it draws", async () => {
    const view = render(<ItemPreview item={item()} renderer="full" />);
    bevyDraws();
    expect(thumb()).toBeNull();

    env.account = ACCOUNT;
    view.rerender(<ItemPreview item={item()} renderer="full" />);
    await act(async () => {
      await vi.waitFor(() => expect(env.profile).not.toBeNull());
      env.profile!({ avatar: { bodyShape: MALE, wearables: [] } });
    });
    expect(params().get("profile")).toBe(ACCOUNT);
    expect(thumb()).not.toBeNull();
  });

  test("signing in and out before the profile is read mounts a new guest frame, covered until it draws", () => {
    const view = render(<ItemPreview item={item()} renderer="full" />);
    const first = frame();
    bevyDraws();
    expect(thumb()).toBeNull();

    env.account = ACCOUNT;
    view.rerender(<ItemPreview item={item()} renderer="full" />);
    expect(frame()).toBeNull();
    env.account = null;
    view.rerender(<ItemPreview item={item()} renderer="full" />);

    expect(frame()).not.toBeNull();
    expect(frame()).not.toBe(first);
    expect(thumb()).not.toBeNull();
    bevyDraws();
    expect(thumb()).toBeNull();
  });

  test("with the profile already read, signing in and out before the account's frame draws covers the new guest frame", () => {
    primeShopQuery(["wearer-profile", ACCOUNT], { avatar: { bodyShape: MALE, wearables: [] } });
    const view = render(<ItemPreview item={item()} renderer="full" />);
    bevyDraws();
    expect(thumb()).toBeNull();

    env.account = ACCOUNT;
    view.rerender(<ItemPreview item={item()} renderer="full" />);
    expect(params().get("profile")).toBe(ACCOUNT);
    env.account = null;
    view.rerender(<ItemPreview item={item()} renderer="full" />);

    expect(params().get("profile")).toBe("default");
    expect(thumb()).not.toBeNull();
    bevyDraws();
    expect(thumb()).toBeNull();
  });

  test("an update goes to the frame in place, and a frame that boots again with nothing changed is not sent one", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    const win = frame()!.contentWindow!;
    const posted = vi.spyOn(win, "postMessage");
    fromBevy({ type: "ready" });
    bevyDraws();
    expect(posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update")).toEqual([]);
    expect(frame()!.contentWindow).toBe(win);
  });

  test("messages from another window or origin are ignored", () => {
    render(<ItemPreview item={item()} renderer="full" />);
    bevyDraws();
    cleanup();

    render(<ItemPreview item={item()} renderer="full" />);
    fromBevy({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "bevy" } }, window, window.location.origin);
    fromPreview({ type: "load", payload: { renderer: "bevy" } }, frame()!.contentWindow, "https://evil.example");
    fromPreview({ type: "load", payload: { renderer: "bevy" } }, frame()!.contentWindow, PREVIEW);
    expect(thumb()).not.toBeNull();
  });
});

describe("the page's own controls, over a Unity frame that drew with Babylon", () => {
  // wearable-preview's Unity request can end up drawn by its Babylon renderer; only then does the page draw a view
  // switch and an emote playbar of its own.
  function unityDrewWithBabylon(over: Partial<CatalogItem> = {}) {
    const view = render(<ItemPreview item={item(over)} renderer="full" />);
    bevyFails();
    fromPreview({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "babylon" } });
    return view;
  }

  test("the item alone failing where the avatar had drawn goes back to the avatar, in a fresh frame, not to the item again", () => {
    unityDrewWithBabylon();
    const first = frame();
    fireEvent.click(screen.getByRole("button", { name: "Item" }));
    fromPreview({ type: "error", payload: { message: "no item alone" } });

    expect(frame()).not.toBe(first);
    expect(params().get("type")).toBe("avatar");
    expect(params().get("unity")).toBe("true");
    expect(thumb()).not.toBeNull();
    fromPreview({ type: "load", payload: { renderer: "babylon" } });
    expect(screen.getByRole("button", { name: "On avatar" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("the page's view switch mounts a new frame for the item alone, covered until it draws", () => {
    unityDrewWithBabylon();
    const first = frame();

    fireEvent.click(screen.getByRole("button", { name: "Item" }));
    expect(frame()).not.toBe(first);
    expect(params().get("type")).toBe("wearable");
    expect(params().getAll("urn")).toEqual([URN]);
    expect(params().has("profile")).toBe(false);
    expect(thumb()).not.toBeNull();
    fromPreview({ type: "load", payload: { renderer: "babylon" } });
    expect(thumb()).toBeNull();
  });

  test("an emote's play button asks the preview's controller to play it again", () => {
    unityDrewWithBabylon({ category: "emote" } as Partial<CatalogItem>);
    const posted = vi.spyOn(frame()!.contentWindow!, "postMessage");
    fireEvent.click(screen.getByRole("button", { name: "Play emote" }));
    expect(posted.mock.calls.at(-1)![0]).toMatchObject({ type: "controller_request", payload: { namespace: "emote", method: "play" } });
  });

  test("an emote under that frame gets the closer wheel zoom Bevy is not given", () => {
    render(<ItemPreview item={item({ category: "emote" } as Partial<CatalogItem>)} renderer="full" />);
    bevyFails();
    expect(params().get("wheelZoom")).toBe("1.5");
  });
});
