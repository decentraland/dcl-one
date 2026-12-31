// The wearable-preview iframe on its own: what reaches the preview as an update, what needs a new mount, and how long a
// mount may stay silent.

import { act, cleanup, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useEffect, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import PreviewFrame, { ItemPreviewSession, type PreviewFrameOptions } from "./PreviewFrame";

const MAINNET = "https://wearable-preview.decentraland.org";
const TESTNET = "https://wearable-preview.decentraland.zone";
const HOODIE = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:0";
const HAT = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:1";
const DANCE = "urn:decentraland:matic:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:2";
const TESTNET_HAT = "urn:decentraland:amoy:collections-v2:0x0768847951fddd4e73e670800da26d953a77059b:1";

const UNITY: Partial<PreviewFrameOptions> = { unity: true, unityMode: "marketplace" };

const frame = () => screen.getByTitle("3D preview") as HTMLIFrameElement;
const params = () => new URL(frame().src).searchParams;

function fromPreview(data: unknown, origin = MAINNET) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source: frame().contentWindow, origin }));
  });
}

function mount(options: PreviewFrameOptions, loadTimeoutMs?: number) {
  const onLoad = vi.fn();
  const onError = vi.fn();
  const view = render(<PreviewFrame options={options} loadTimeoutMs={loadTimeoutMs} onLoad={onLoad} onError={onError} />);
  const change = (next: PreviewFrameOptions) =>
    view.rerender(<PreviewFrame options={next} loadTimeoutMs={loadTimeoutMs} onLoad={onLoad} onError={onError} />);
  return { onLoad, onError, change };
}

/** The preview boots and, given a renderer, draws its first scene: Unity takes no update before that. */
function booted(drew?: "unity" | "babylon") {
  const win = frame().contentWindow!;
  const posted = vi.spyOn(win, "postMessage");
  fromPreview({ type: "ready" });
  if (drew) fromPreview({ type: "load", payload: { renderer: drew } });
  const updates = () => posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update").map(([message]) => message as { payload: { options: Record<string, unknown> } });
  return { win, updates };
}

/** What wearable-preview runs on: the mount URL's options with the update laid over them (its useOptions). */
function applied(update: Record<string, unknown>): Record<string, unknown> {
  return { ...Object.fromEntries(params()), ...update };
}

/** document.hidden under the test's control, with the event a real tab sends when it changes. */
function hiddenPage(hidden: boolean) {
  let state = hidden;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => state });
  const set = (next: boolean) => {
    state = next;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  // Without act: for a change queued on the fake clock, which runs inside the test's own act.
  const now = (next: boolean) => {
    state = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  return { show: () => set(false), hide: () => set(true), now, restore: () => delete (document as { hidden?: boolean }).hidden };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("updates", () => {
  test("an update never carries the renderer's options, which Unity reads from the mount URL only", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", ...UNITY });
    expect(params().get("unity")).toBe("true");
    expect(params().get("mode")).toBe("marketplace");
    const { win, updates } = booted("unity");

    change({ urns: [HAT], profile: "default", ...UNITY });
    expect(frame().contentWindow).toBe(win);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.payload.options).toMatchObject({ urns: [HAT], profile: "default" });
    expect("unity" in updates()[0]!.payload.options).toBe(false);
    expect("unityMode" in updates()[0]!.payload.options).toBe(false);
  });

  test("under Unity an update carries only the options Unity applies from one; the rest stay on the mount URL", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", disableFadeEffect: true, ...UNITY });
    const { win, updates } = booted("unity");

    change({ urns: [HAT], profile: "default", disableFadeEffect: true, ...UNITY });
    expect(frame().contentWindow).toBe(win);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.payload.options).toMatchObject({ urns: [HAT], profile: "default" });
    expect(Object.keys(updates()[0]!.payload.options)).not.toContain("disableFadeEffect");

    // A change to such an option cannot go as an update: it mounts again.
    change({ urns: [HAT], profile: "default", ...UNITY });
    expect(updates()).toHaveLength(1);
    expect(frame().contentWindow).not.toBe(win);
    expect(params().has("disableFadeEffect")).toBe(false);
  });

  test("under Unity the next update waits for the answer to the last, and an answer for a scene the page left is not passed on", () => {
    const { change, onLoad, onError } = mount({ urns: [HOODIE], profile: "default", ...UNITY });
    const { updates } = booted("unity");
    expect(onLoad).toHaveBeenCalledTimes(1);

    change({ urns: [HAT], profile: "default", ...UNITY });
    change({ urns: [HOODIE, HAT], profile: "default", ...UNITY });
    expect(updates()).toHaveLength(1);

    // The answer for the scene before: not the page's, and the next scene goes now.
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(updates()).toHaveLength(2);
    expect(updates()[1]!.payload.options.urns).toEqual([HOODIE, HAT]);

    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).toHaveBeenCalledTimes(2);

    // An error for a scene the page has left takes nothing down either.
    change({ urns: [HAT], profile: "default", ...UNITY });
    change({ urns: [HOODIE], profile: "default", ...UNITY });
    fromPreview({ type: "error", payload: { message: "not found" } });
    expect(onError).not.toHaveBeenCalled();
    expect(updates().at(-1)!.payload.options.urns).toEqual([HOODIE]);
  });

  test("under Unity a scene that never answers holds the next one only for a while, which then gets a fresh iframe", () => {
    vi.useFakeTimers();
    const { change, onLoad, onError } = mount({ urns: [HOODIE], profile: "default", ...UNITY });
    const { win, updates } = booted("unity");
    onLoad.mockClear();
    change({ urns: [HAT], profile: "default", ...UNITY });
    change({ urns: [HOODIE, HAT], profile: "default", ...UNITY });
    expect(updates()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(2_999));
    expect(updates()).toHaveLength(1);
    expect(frame().contentWindow).toBe(win);

    act(() => vi.advanceTimersByTime(1));
    expect(updates()).toHaveLength(1);
    expect(frame().contentWindow).not.toBe(win);
    expect(params().getAll("urn")).toEqual([HOODIE, HAT]);

    // The retired iframe's late answers, for the scene before, count for nothing.
    for (const data of [{ type: "load", payload: { renderer: "unity" } }, { type: "error", payload: { message: "late" } }]) {
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data, source: win, origin: MAINNET }));
      });
    }
    expect(onLoad).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    fromPreview({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).toHaveBeenCalledTimes(1);
  });

  test("under Unity a frame that boots again is replaced by a fresh one, whose start failing is reported", () => {
    const { change, onLoad, onError } = mount({ urns: [HOODIE], profile: "default", ...UNITY }, 45_000);
    const { win, updates } = booted("unity");
    change({ urns: [HAT], profile: "default", ...UNITY });
    expect(updates()).toHaveLength(1);
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).toHaveBeenCalledTimes(2);

    // The same iframe boots again: it has lost its scene, and the next one is drawn in a fresh iframe.
    fromPreview({ type: "ready" });
    expect(frame().contentWindow).not.toBe(win);
    expect(params().getAll("urn")).toEqual([HAT]);

    change({ urns: [HOODIE, HAT], profile: "default", ...UNITY });
    fromPreview({ type: "ready" });
    fromPreview({ type: "error", payload: { message: "unity could not start" } });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("under Unity the fresh frame after a second boot has a load deadline of its own", () => {
    vi.useFakeTimers();
    const { onError } = mount({ urns: [HOODIE], profile: "default", ...UNITY }, 45_000);
    booted("unity");
    act(() => vi.advanceTimersByTime(30_000));
    fromPreview({ type: "ready" });
    act(() => vi.advanceTimersByTime(44_999));
    expect(onError).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("over Babylon an update goes at once: Babylon drops the answer for a scene it was sent past", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default" });
    const { updates } = booted("babylon");
    change({ urns: [HAT], profile: "default" });
    change({ urns: [HOODIE, HAT], profile: "default" });
    expect(updates()).toHaveLength(2);
  });

  test("over Babylon the same option still goes in every update", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", disableFadeEffect: true });
    const { updates } = booted();
    change({ urns: [HAT], profile: "default", disableFadeEffect: true });
    expect(updates()[0]!.payload.options).toMatchObject({ urns: [HAT], disableFadeEffect: true });
  });

  test("over Babylon an option left unset goes as an update, which Babylon takes whole", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", emote: "fashion", type: "avatar" });
    const { win, updates } = booted();

    change({ urns: [HOODIE], profile: undefined, emote: undefined, type: "wearable" });
    expect(frame().contentWindow).toBe(win);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.payload.options).toMatchObject({ type: "wearable" });
    expect(Object.hasOwn(updates()[0]!.payload.options, "emote")).toBe(true);
    expect(applied(updates()[0]!.payload.options).emote).toBeUndefined();
  });

  test("over Babylon an option the mount URL set and the new options leave out is cleared, not taken back from the URL", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", emote: "fashion", type: "avatar" });
    const { win, updates } = booted();

    change({ urns: [HAT] });
    expect(frame().contentWindow).toBe(win);
    const first = updates()[0]!.payload.options;
    for (const key of ["profile", "emote", "type"]) {
      expect(Object.hasOwn(first, key)).toBe(true);
      expect(applied(first)[key]).toBeUndefined();
    }

    // Every later update clears them again: each one replaces the last whole.
    change({ urns: [HOODIE] });
    const second = updates()[1]!.payload.options;
    expect(second.urns).toEqual([HOODIE]);
    expect(Object.hasOwn(second, "profile")).toBe(true);
    expect(applied(second).profile).toBeUndefined();
  });
});

describe("a new mount", () => {
  test("under Unity, leaving unset an option the mount URL set mounts again with the new options", () => {
    const { change } = mount({ urns: [DANCE], profile: "default", wheelZoom: 1.5, wheelStart: 100, ...UNITY });
    const { win, updates } = booted();

    // Unity skips an unset key in an update, so the closer zoom would stay on the next item.
    change({ urns: [HAT], profile: "default", emote: "fashion", ...UNITY });
    expect(updates()).toHaveLength(0);
    expect(frame().contentWindow).not.toBe(win);
    expect(params().getAll("urn")).toEqual([HAT]);
    expect(params().has("wheelZoom")).toBe(false);
    expect(params().get("emote")).toBe("fashion");
    expect(params().get("unity")).toBe("true");
  });

  test("under Unity, leaving unset an option an earlier update set mounts again too", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default", ...UNITY });
    const first = booted("unity");

    change({ urns: [HOODIE], profile: "default", emote: "fashion", ...UNITY });
    expect(first.updates()).toHaveLength(1);
    expect(frame().contentWindow).toBe(first.win);

    change({ urns: [HAT], profile: "default", ...UNITY });
    expect(first.updates()).toHaveLength(1);
    expect(frame().contentWindow).not.toBe(first.win);
    expect(params().has("emote")).toBe(false);

    // The new mount holds only its URL's options: a later change it can carry goes as an update again.
    const second = booted("unity");
    change({ urns: [HOODIE], profile: "default", ...UNITY });
    expect(second.updates()).toHaveLength(1);
    expect(frame().contentWindow).toBe(second.win);
  });

  test("an item on another network mounts the preview that reads it, and only its messages count", () => {
    const { change, onLoad } = mount({ urns: [HOODIE], profile: "default" });
    booted();

    change({ urns: [TESTNET_HAT], profile: "default" });
    expect(frame().src.startsWith(`${TESTNET}/?`)).toBe(true);
    expect(params().get("env")).toBe("dev");
    fromPreview({ type: "load", payload: { renderer: "babylon" } }, MAINNET);
    expect(onLoad).not.toHaveBeenCalled();
    fromPreview({ type: "load", payload: { renderer: "babylon" } }, TESTNET);
    expect(onLoad).toHaveBeenCalledWith("babylon");
  });

  test("a retiring iframe cannot answer for the one replacing it", () => {
    vi.useFakeTimers();
    const onLoad = vi.fn();
    const onError = vi.fn();
    const retiring: { win: Window | null } = { win: null };
    // Its effect runs after PreviewFrame's in the same commit: the frame has chosen a new mount, and React has not
    // replaced the iframe yet.
    function Page({ options }: { options: PreviewFrameOptions }) {
      useEffect(() => {
        if (!retiring.win) return;
        window.dispatchEvent(new MessageEvent("message", { data: { type: "load", payload: { renderer: "unity" } }, source: retiring.win, origin: MAINNET }));
      }, [options]);
      return <PreviewFrame options={options} loadTimeoutMs={45_000} onLoad={onLoad} onError={onError} />;
    }

    const view = render(<Page options={{ urns: [DANCE], emote: "fashion", ...UNITY }} />);
    fromPreview({ type: "ready" });
    retiring.win = frame().contentWindow;
    view.rerender(<Page options={{ urns: [HAT], ...UNITY }} />);

    expect(frame().contentWindow).not.toBe(retiring.win);
    expect(onLoad).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(45_000));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("a change of renderer mounts again", () => {
    const { change } = mount({ urns: [HOODIE], ...UNITY });
    const { win, updates } = booted();
    change({ urns: [HOODIE] });
    expect(updates()).toHaveLength(0);
    expect(frame().contentWindow).not.toBe(win);
    expect(params().has("unity")).toBe(false);
  });

  test("a change made before the preview boots waits for it, unless it needs a new mount", () => {
    const { change } = mount({ urns: [HOODIE], profile: "default" });
    const win = frame().contentWindow!;
    const posted = vi.spyOn(win, "postMessage");
    change({ urns: [HAT], profile: "default" });
    expect(posted).not.toHaveBeenCalled();
    fromPreview({ type: "ready" });
    expect(posted.mock.calls.at(-1)![0]).toMatchObject({ type: "update", payload: { options: { urns: [HAT] } } });

    change({ urns: [HAT], ...UNITY });
    expect(frame().contentWindow).not.toBe(win);
  });

  test("under Unity a change made before the first scene waits for that scene's answer, which is not the change's", () => {
    const { change, onLoad } = mount({ urns: [HOODIE], profile: "default", ...UNITY });
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    change({ urns: [HAT], profile: "default", ...UNITY });
    fromPreview({ type: "ready" });
    // Unity applies no update before its first scene has loaded.
    expect(posted).not.toHaveBeenCalled();

    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).not.toHaveBeenCalled();
    expect(posted.mock.calls.at(-1)![0]).toMatchObject({ type: "update", payload: { options: { urns: [HAT] } } });
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    expect(onLoad).toHaveBeenCalledTimes(1);
  });
});

describe("a mount that stays silent", () => {
  test("counts as failed once the load timeout passes without a load or an error", () => {
    vi.useFakeTimers();
    const { onError } = mount({ urns: [HOODIE], ...UNITY }, 45_000);
    fromPreview({ type: "ready" });
    act(() => vi.advanceTimersByTime(44_999));
    expect(onError).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("does not, once it has drawn or said it failed", () => {
    vi.useFakeTimers();
    const drew = mount({ urns: [HOODIE], ...UNITY }, 45_000);
    fromPreview({ type: "load", payload: { renderer: "unity" } });
    act(() => vi.advanceTimersByTime(60_000));
    expect(drew.onError).not.toHaveBeenCalled();
    cleanup();

    const failed = mount({ urns: [HOODIE], ...UNITY }, 45_000);
    fromPreview({ type: "error", payload: { message: "no config" } });
    act(() => vi.advanceTimersByTime(60_000));
    expect(failed.onError).toHaveBeenCalledTimes(1);
  });

  test("a new mount gets the whole timeout again", () => {
    vi.useFakeTimers();
    const { change, onError } = mount({ urns: [DANCE], wheelZoom: 1.5, ...UNITY }, 45_000);
    act(() => vi.advanceTimersByTime(40_000));
    change({ urns: [HAT], ...UNITY });
    act(() => vi.advanceTimersByTime(40_000));
    expect(onError).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(5_000));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("counts only the time the page is visible, where the preview can draw", () => {
    vi.useFakeTimers();
    const page = hiddenPage(true);
    try {
      const { onError } = mount({ urns: [HOODIE], ...UNITY }, 45_000);
      act(() => vi.advanceTimersByTime(10 * 60_000));
      expect(onError).not.toHaveBeenCalled();

      page.show();
      act(() => vi.advanceTimersByTime(30_000));
      page.hide();
      act(() => vi.advanceTimersByTime(10 * 60_000));
      page.show();
      act(() => vi.advanceTimersByTime(14_999));
      expect(onError).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(1));
      expect(onError).toHaveBeenCalledTimes(1);

      // Spent: hiding and showing the page again does not time it once more.
      page.hide();
      page.show();
      act(() => vi.advanceTimersByTime(60_000));
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      page.restore();
    }
  });

  test("a page hidden just as the visible time runs out, before the timeout runs, has it run as soon as it is shown", () => {
    vi.useFakeTimers();
    const page = hiddenPage(false);
    try {
      // Queued before the mount, so at 45 s it runs ahead of the frame's own timeout.
      setTimeout(() => page.now(true), 45_000);
      const { onError } = mount({ urns: [HOODIE], ...UNITY }, 45_000);
      act(() => vi.advanceTimersByTime(45_000));
      expect(onError).not.toHaveBeenCalled();

      page.show();
      act(() => vi.advanceTimersByTime(0));
      expect(onError).toHaveBeenCalledTimes(1);
      act(() => vi.advanceTimersByTime(100_000));
      page.hide();
      page.show();
      act(() => vi.advanceTimersByTime(100_000));
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      page.restore();
    }
  });

  test("without a timeout, waits as long as it takes", () => {
    vi.useFakeTimers();
    const { onError } = mount({ urns: [HOODIE] });
    act(() => vi.advanceTimersByTime(10 * 60_000));
    expect(onError).not.toHaveBeenCalled();
  });
});

describe("ambient playback", () => {
  const controls = (posted: { mock: { calls: unknown[][] } }) =>
    posted.mock.calls
      .map(([message]) => message as { type?: string; payload?: { namespace?: string; method?: string } })
      .filter((message) => message.type === "controller_request")
      .map((message) => `${message.payload?.namespace}.${message.payload?.method}`);

  test("mutes each scene it draws and plays its emote again each time it ends", () => {
    render(<PreviewFrame options={{ urns: [HOODIE], emote: "fashion" }} ambient onLoad={vi.fn()} onError={vi.fn()} />);
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    fromPreview({ type: "ready" });
    expect(controls(posted)).toEqual([]);
    fromPreview({ type: "load", payload: { renderer: "babylon" } });
    expect(controls(posted)).toEqual(["emote.disableSound"]);
    fromPreview({ type: "emote_event", payload: { type: "animation_loop" } });
    expect(controls(posted)).toEqual(["emote.disableSound"]);
    fromPreview({ type: "emote_event", payload: { type: "animation_end" } });
    fromPreview({ type: "emote_event", payload: { type: "animation_end" } });
    expect(controls(posted)).toEqual(["emote.disableSound", "emote.play", "emote.play"]);
  });

  test("an emote ending in another preview on the page plays nothing here", () => {
    render(<PreviewFrame options={{ urns: [HOODIE] }} ambient onLoad={vi.fn()} onError={vi.fn()} />);
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    fromPreview({ type: "ready" });
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "emote_event", payload: { type: "animation_end" } }, source: window, origin: MAINNET }));
    });
    expect(controls(posted)).toEqual([]);
  });

  test("off by default: a scene keeps its sound and its emote plays once", () => {
    const { onLoad } = mount({ urns: [HOODIE] });
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    fromPreview({ type: "ready" });
    fromPreview({ type: "load", payload: { renderer: "babylon" } });
    fromPreview({ type: "emote_event", payload: { type: "animation_end" } });
    expect(onLoad).toHaveBeenCalledWith("babylon");
    expect(controls(posted)).toEqual([]);
  });
});

describe("a frame's first moments in the document", () => {
  // Whatever mounts the frame, and whenever React gets round to the effects that follow, a message the frame posts once
  // it is in the document is heard: here it posts from the same commit that inserts it, before any passive effect runs.
  function PostsOnInsert({ data, origin }: { data: unknown; origin: string }) {
    useLayoutEffect(() => {
      const node = document.querySelector<HTMLIFrameElement>('iframe[title="3D preview"]')!;
      window.dispatchEvent(new MessageEvent("message", { data, source: node.contentWindow, origin }));
    }, []);
    return null;
  }

  test("a `load` posted as the frame enters the document is heard", () => {
    const onLoad = vi.fn();
    render(
      <>
        <PreviewFrame options={{ urns: [HOODIE], bevy: true }} onLoad={onLoad} onError={vi.fn()} />
        <PostsOnInsert data={{ type: "load", payload: { renderer: "bevy" } }} origin={window.location.origin} />
      </>,
    );
    expect(onLoad).toHaveBeenCalledWith("bevy");
  });

  test("an `error` posted as the frame enters the document is heard", () => {
    const onError = vi.fn();
    render(
      <>
        <PreviewFrame options={{ urns: [HOODIE], bevy: true }} onLoad={vi.fn()} onError={onError} />
        <PostsOnInsert data={{ type: "error", payload: { message: "no start" } }} origin={window.location.origin} />
      </>,
    );
    expect(onError).toHaveBeenCalledWith("no start");
  });
});

describe("from a catalogue card to the detail", () => {
  const account = "0x123";
  const loaded = { type: "load", payload: { renderer: "bevy", canPark: true } };
  const host = (view: "card" | "gap" | "detail", onLoad = vi.fn(), urn = HAT, shopper: string | null = account) => (
    <ItemPreviewSession account={shopper}>
      {view !== "gap" && (
        <PreviewFrame
          key={view}
          card={view === "card"}
          loadTimeoutMs={10000}
          ambient={view === "card" && urn === DANCE}
          detailAccount={shopper}
          options={{ bevy: true, unityMode: "marketplace", urns: [urn], profile: shopper ?? "default" }}
          onLoad={onLoad}
          onError={vi.fn()}
        />
      )}
    </ItemPreviewSession>
  );
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "moveBefore");
  beforeEach(() => {
    Object.defineProperty(Element.prototype, "moveBefore", { configurable: true, value: Node.prototype.insertBefore });
  });
  afterEach(() => {
    cleanup();
    if (original) Object.defineProperty(Element.prototype, "moveBefore", original);
    else Reflect.deleteProperty(Element.prototype, "moveBefore");
  });

  test.each(["card", "gap", "detail"])("keeps the same scene when the answer arrives in the %s", async (phase) => {
    const view = render(host("card"));
    const node = frame();
    const onLoad = vi.fn();
    const answer = () => fromPreview(loaded, window.location.origin);
    if (phase === "card") answer();
    view.rerender(host("gap"));
    if (phase === "gap") answer();
    await act(async () => view.rerender(host("detail", onLoad)));
    expect(frame()).toBe(node);
    if (phase === "detail") {
      expect(onLoad).not.toHaveBeenCalled();
      answer();
    }
    expect(onLoad).toHaveBeenCalledExactlyOnceWith("bevy");
  });

  test("a card replacement drops the previous mount even while loading", () => {
    const view = render(host("card"));
    const old = frame();
    view.rerender(host("card", vi.fn(), TESTNET_HAT));
    expect(frame()).not.toBe(old);
    expect(params().get("urn")).toBe(TESTNET_HAT);
  });

  test.each([HAT, HOODIE])("the eighth card transfers only to its own detail (%s)", async (urn) => {
    const view = render(host("card", vi.fn(), HOODIE));
    const first = frame();
    for (let i = 0; i < 8; i++) {
      if (i) view.rerender(host("card", vi.fn(), i % 2 ? HAT : HOODIE));
      expect(frame()).toBe(first);
      fromPreview(loaded, window.location.origin);
      view.rerender(host("gap"));
    }
    await act(async () => view.rerender(host("detail", vi.fn(), urn)));
    expect(frame() === first).toBe(urn === HAT);
  });

  test("a one-shot emote that ends between hovers replays only on return to the card", async () => {
    const view = render(host("card", vi.fn(), DANCE));
    const node = frame();
    Object.defineProperty(node, "contentWindow", { configurable: true, value: node.contentWindow });
    const post = vi.spyOn(node.contentWindow!, "postMessage");
    const ended = { type: "emote_event", payload: { type: "animation_end" } };
    fromPreview(loaded, window.location.origin);
    view.rerender(host("gap"));
    post.mockClear();
    fromPreview(ended, window.location.origin);
    expect(post).not.toHaveBeenCalled();
    await act(async () => view.rerender(host("card", vi.fn(), DANCE)));
    expect(post.mock.calls.map(([message]) => message.payload.method)).toEqual(["play"]);
    view.rerender(host("gap"));
    fromPreview(ended, window.location.origin);
    post.mockClear();
    await act(async () => view.rerender(host("detail", vi.fn(), DANCE)));
    expect(post.mock.calls.map(([message]) => message.payload.method)).toEqual(["enableSound"]);
  });

  test("opens a fresh frame after the card times out", () => {
    vi.useFakeTimers();
    const view = render(host("card"));
    const expired = frame();
    act(() => vi.advanceTimersByTime(10000));
    view.rerender(host("detail"));
    expect(frame()).not.toBe(expired);
  });

  test("a silent emote repeats on the card and the same frame restores sound and normal playback in detail", async () => {
    const view = render(host("card", vi.fn(), DANCE));
    const node = frame();
    const origin = window.location.origin;
    expect(node.hasAttribute("data-preview-card")).toBe(true);
    // Keep the same Window across the insertBefore used to simulate moveBefore in jsdom.
    Object.defineProperty(node, "contentWindow", { configurable: true, value: node.contentWindow });
    const post = vi.spyOn(node.contentWindow!, "postMessage");
    const ended = { type: "emote_event", payload: { type: "animation_end" } };
    fromPreview(loaded, origin);
    fromPreview(ended, origin);
    expect(post.mock.calls.map(([message]) => message.payload.method)).toEqual(["disableSound", "play"]);
    view.rerender(host("gap"));
    expect(node.hasAttribute("data-preview-card")).toBe(true);
    post.mockClear();
    await act(async () => view.rerender(host("detail", vi.fn(), DANCE)));
    expect(frame()).toBe(node);
    expect(node.hasAttribute("data-preview-card")).toBe(false);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ method: "enableSound" }) }), origin);
    post.mockClear();
    fromPreview(ended, origin);
    expect(post).not.toHaveBeenCalled();
  });

  test("a detail for a different product keeps the card silent until the replacement draws", () => {
    const view = render(host("card", vi.fn(), DANCE));
    const node = frame();
    fromPreview(loaded, window.location.origin);
    view.rerender(host("detail", vi.fn(), HAT));
    expect(frame()).toBe(node);
    expect(node.hasAttribute("data-preview-card")).toBe(true);
    const post = vi.spyOn(node.contentWindow!, "postMessage");
    fromPreview(loaded, window.location.origin);
    expect(node.hasAttribute("data-preview-card")).toBe(false);
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ method: "enableSound" }) }), window.location.origin);
  });

  test("a foreign message cannot finish a card between mounts", async () => {
    const view = render(host("card"));
    view.rerender(host("gap"));
    fromPreview(loaded, "https://another.invalid");
    window.dispatchEvent(new MessageEvent("message", { data: loaded, source: window, origin: window.location.origin }));
    const onLoad = vi.fn();
    await act(async () => view.rerender(host("detail", onLoad)));
    expect(onLoad).not.toHaveBeenCalled();
  });

  test("drops an unfinished card on another product, logout or a missed handoff", () => {
    vi.useFakeTimers();
    const view = render(host("card"));
    const node = frame();
    view.rerender(host("detail", vi.fn(), HOODIE));
    expect(frame()).not.toBe(node);
    view.rerender(host("card"));
    const next = frame();
    view.rerender(host("detail", vi.fn(), HAT, null));
    expect(frame()).not.toBe(next);
    view.rerender(host("card"));
    const abandoned = frame();
    view.rerender(host("gap"));
    act(() => vi.advanceTimersByTime(501));
    expect(abandoned.isConnected).toBe(false);
  });

  test("suspends a finished card after the short handoff and releases it on the catalogue deadline", () => {
    vi.useFakeTimers();
    const view = render(host("card"));
    fromPreview(loaded, window.location.origin);
    view.rerender(host("gap"));
    const node = frame();
    const posted = vi.spyOn(node.contentWindow!, "postMessage");
    act(() => vi.advanceTimersByTime(501));
    expect(posted).toHaveBeenCalledWith({ type: "park" }, window.location.origin);
    act(() => vi.advanceTimersByTime(15000));
    expect(node.isConnected).toBe(false);
  });
});

describe("the Bevy avatar preview", () => {
  const BEVY = () => window.location.origin;
  const fromBevy = (data: unknown) => fromPreview(data, BEVY());

  test("mounts this site's /avatar-preview/ with the same options, Unity's mode among them, and not the renderer switch", () => {
    mount({ urns: [HOODIE], profile: "default", unityMode: "builder", bevy: true });
    const src = new URL(frame().src);
    expect(`${src.origin}${src.pathname}`).toBe(`${BEVY()}/avatar-preview/`);
    expect(params().getAll("urn")).toEqual([HOODIE]);
    expect(params().get("mode")).toBe("builder");
    expect(params().has("bevy")).toBe(false);
    expect(params().has("unity")).toBe(false);
    expect(params().has("env")).toBe(false);
  });

  test("testnet items go to the same page told to read testnet, and moving between networks mounts again", () => {
    const { change } = mount({ urns: [TESTNET_HAT], bevy: true });
    expect(new URL(frame().src).origin).toBe(BEVY());
    expect(params().get("env")).toBe("dev");
    const first = frame().contentWindow;
    fromBevy({ type: "ready" });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    change({ urns: [HAT], bevy: true });
    expect(frame().contentWindow).not.toBe(first);
    expect(params().has("env")).toBe(false);
  });

  test("its answers count from this site's origin, and name Bevy", () => {
    const { onLoad } = mount({ urns: [HOODIE], bevy: true });
    fromPreview({ type: "load", payload: { renderer: "bevy" } }, MAINNET);
    expect(onLoad).not.toHaveBeenCalled();
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    expect(onLoad).toHaveBeenCalledWith("bevy");
  });

  test("an error tells whether its iframe had answered before: a boot failure, or a scene's", () => {
    const first = mount({ urns: [HOODIE], bevy: true });
    fromBevy({ type: "error", payload: { message: "no start" } });
    expect(first.onError).toHaveBeenLastCalledWith("no start");
    cleanup();
    const second = mount({ urns: [HOODIE], bevy: true });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    fromBevy({ type: "error", payload: { message: "no wearable" } });
    expect(second.onError).toHaveBeenLastCalledWith("no wearable", { drawn: true });
  });

  test("an update goes whole, and scenes go one at a time: the answer for one the page left is not passed on", () => {
    const { onLoad, change } = mount({ urns: [HOODIE], disableFadeEffect: true, bevy: true });
    const win = frame().contentWindow!;
    const posted = vi.spyOn(win, "postMessage");
    const updates = () => posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update").map(([message]) => (message as { payload: { options: Record<string, unknown> } }).payload.options);
    fromBevy({ type: "ready" });
    change({ urns: [HAT], disableFadeEffect: true, bevy: true });
    // Before the first scene answers, nothing is sent: its answer could not be told from the change's.
    expect(updates()).toEqual([]);
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    expect(onLoad).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({ urns: [HAT], disableFadeEffect: true });
    expect(Object.keys(updates()[0]!)).not.toContain("bevy");

    change({ urns: [HOODIE, HAT], disableFadeEffect: true, bevy: true });
    expect(updates()).toHaveLength(1);
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    expect(onLoad).not.toHaveBeenCalled();
    expect(updates()).toHaveLength(2);
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(frame().contentWindow).toBe(win);
  });

  test("an error after a load is reported to the page as one before it is", () => {
    const { onLoad, onError } = mount({ urns: [HOODIE], bevy: true });
    fromBevy({ type: "ready" });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    expect(onLoad).toHaveBeenCalledWith("bevy");
    fromBevy({ type: "error", payload: { message: "the renderer panicked" } });
    expect(onError).toHaveBeenCalledWith("the renderer panicked", { drawn: true });
  });

  test("a start that fails is reported whatever the page changed meanwhile, and nothing more is sent to it", () => {
    const { onError, change } = mount({ urns: [HOODIE], bevy: true });
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    fromBevy({ type: "ready" });
    change({ urns: [HAT], bevy: true });
    fromBevy({ type: "error", payload: { message: "renderer failed to start" } });
    expect(onError).toHaveBeenCalledWith("renderer failed to start");
    expect(posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update")).toEqual([]);
  });

  test("an error answering a scene the page has left may be the renderer dying: the latest options go to a fresh iframe with its own deadline", () => {
    vi.useFakeTimers();
    const { onError, change } = mount({ urns: [HOODIE], bevy: true }, 45_000);
    const first = frame().contentWindow;
    fromBevy({ type: "ready" });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    change({ urns: [HAT], bevy: true });
    change({ urns: [HOODIE, HAT], bevy: true });
    fromBevy({ type: "error", payload: { message: "the renderer panicked" } });
    expect(frame().contentWindow).not.toBe(first);
    expect(params().getAll("urn")).toEqual([HOODIE, HAT]);
    expect(onError).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(45_000));
    expect(onError).toHaveBeenCalledWith("The preview did not load in time.");
  });

  test("an option an earlier update set and the next one leaves out is cleared, since Bevy keeps every update's", () => {
    const { change } = mount({ urns: [HOODIE], bevy: true });
    const posted = vi.spyOn(frame().contentWindow!, "postMessage");
    const updates = () => posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update").map(([message]) => (message as { payload: { options: Record<string, unknown> } }).payload.options);
    fromBevy({ type: "ready" });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    change({ urns: [HOODIE], skin: "ff0000", bevy: true });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    change({ urns: [HOODIE], bevy: true });
    // What Bevy runs on: the mount URL's options with every update laid over them in turn (preview.js state.overrides).
    const merged = updates().reduce<Record<string, unknown>>((all, update) => ({ ...all, ...update }), Object.fromEntries(params()));
    expect(updates()).toHaveLength(2);
    expect(Object.keys(updates()[1]!)).toContain("skin");
    expect(merged.skin).toBeUndefined();
  });

  describe("`started`, posted once its engine can render", () => {
    test("is not a load: nothing is reported, and the first scene is still awaited", () => {
      const { onLoad, onError, change } = mount({ urns: [HOODIE], bevy: true });
      const posted = vi.spyOn(frame().contentWindow!, "postMessage");
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      expect(onLoad).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      change({ urns: [HAT], bevy: true });
      expect(posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update")).toEqual([]);
    });

    test("an error after it, before the first load, is reported as a content error", () => {
      const { onError } = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      fromBevy({ type: "error", payload: { message: "the requested item's model could not be loaded: " + HOODIE } });
      expect(onError.mock.calls).toEqual([["the requested item's model could not be loaded: " + HOODIE, { contentError: true }]]);
    });

    test("an error without it is a failed start, reported as before", () => {
      const { onError } = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "error", payload: { message: "renderer failed to start" } });
      expect(onError.mock.calls).toEqual([["renderer failed to start"]]);
    });

    test("a content error for options the page has left sends the latest ones to a fresh iframe, reporting nothing", () => {
      const { onError, change } = mount({ urns: [HOODIE], bevy: true });
      const first = frame().contentWindow;
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      change({ urns: [HAT], bevy: true });
      fromBevy({ type: "error", payload: { message: "the requested item's model could not be loaded: " + HOODIE } });
      expect(onError).not.toHaveBeenCalled();
      expect(frame().contentWindow).not.toBe(first);
      expect(params().getAll("urn")).toEqual([HAT]);
    });

    test("an error after a load is reported as before, with or without it", () => {
      const { onError, change } = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      fromBevy({ type: "load", payload: { renderer: "bevy" } });
      change({ urns: [HAT], bevy: true });
      fromBevy({ type: "error", payload: { message: "could not load body" } });
      expect(onError.mock.calls).toEqual([["could not load body", { drawn: true }]]);
    });

    test("changes nothing after a load or when repeated, and is ignored from another window or origin", () => {
      const late = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "load", payload: { renderer: "bevy" } });
      fromBevy({ type: "started" });
      late.change({ urns: [HAT], bevy: true });
      fromBevy({ type: "error", payload: { message: "late" } });
      expect(late.onError.mock.calls).toEqual([["late", { drawn: true }]]);
      cleanup();

      const twice = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      fromBevy({ type: "started" });
      fromBevy({ type: "error", payload: { message: "missing model" } });
      expect(twice.onError.mock.calls).toEqual([["missing model", { contentError: true }]]);
      cleanup();

      const elsewhere = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data: { type: "started" }, source: window, origin: BEVY() }));
      });
      fromPreview({ type: "started" }, MAINNET);
      fromBevy({ type: "error", payload: { message: "renderer failed to start" } });
      expect(elsewhere.onError.mock.calls).toEqual([["renderer failed to start"]]);
    });

    test("a fatal error after it is a failed start: reported as before, and nothing more is sent", () => {
      const { onError, change } = mount({ urns: [HOODIE], bevy: true });
      const posted = vi.spyOn(frame().contentWindow!, "postMessage");
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      change({ urns: [HAT], bevy: true });
      fromBevy({ type: "error", payload: { message: "panicked at src/host.rs", fatal: true } });
      expect(onError.mock.calls).toEqual([["panicked at src/host.rs"]]);
      expect(posted.mock.calls.filter(([message]) => (message as { type?: string }).type === "update")).toEqual([]);
    });

    test("a fatal error after a load is reported as one after a draw, marked fatal", () => {
      const { onError, change } = mount({ urns: [HOODIE], bevy: true });
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      fromBevy({ type: "load", payload: { renderer: "bevy" } });
      change({ urns: [HAT], bevy: true });
      fromBevy({ type: "error", payload: { message: "panicked", fatal: true } });
      expect(onError.mock.calls).toEqual([["panicked", { drawn: true, fatal: true }]]);
    });

    test("a stale one from the iframe a remount retired does not count for the new iframe", () => {
      const { onError, change } = mount({ urns: [HOODIE], bevy: true });
      const retired = frame().contentWindow!;
      fromBevy({ type: "ready" });
      change({ urns: [TESTNET_HAT], bevy: true });
      expect(frame().contentWindow).not.toBe(retired);
      act(() => {
        window.dispatchEvent(new MessageEvent("message", { data: { type: "started" }, source: retired, origin: BEVY() }));
      });
      fromBevy({ type: "ready" });
      fromBevy({ type: "error", payload: { message: "renderer failed to start" } });
      expect(onError.mock.calls).toEqual([["renderer failed to start"]]);
    });

    test("does not stop the load timeout", () => {
      vi.useFakeTimers();
      const { onError } = mount({ urns: [HOODIE], bevy: true }, 45_000);
      fromBevy({ type: "ready" });
      fromBevy({ type: "started" });
      act(() => vi.advanceTimersByTime(45_000));
      expect(onError.mock.calls).toEqual([["The preview did not load in time."]]);
    });

    test("from Unity changes nothing: its error is a failed start", () => {
      const { onError } = mount({ urns: [HOODIE], ...UNITY });
      fromPreview({ type: "ready" });
      fromPreview({ type: "started" });
      fromPreview({ type: "error", payload: { message: "unity failed" } });
      expect(onError.mock.calls).toEqual([["unity failed"]]);
    });
  });

  test("turning Bevy off mounts wearable-preview", () => {
    const { change } = mount({ urns: [HOODIE], bevy: true });
    fromBevy({ type: "ready" });
    fromBevy({ type: "load", payload: { renderer: "bevy" } });
    change({ urns: [HOODIE] });
    expect(new URL(frame().src).origin).toBe(MAINNET);
  });
});

describe("a decorative frame", () => {
  const BEVY = () => window.location.origin;
  const OUTFIT: PreviewFrameOptions = { urns: [HOODIE], profile: "default", bevy: true };
  // A press on the drawing moves focus into the frame's document: this page sees the iframe focused and its own window blur.
  const pressed = () =>
    act(() => {
      frame().focus();
      window.dispatchEvent(new Event("blur"));
    });
  const released = () =>
    act(() => {
      frame().contentWindow!.dispatchEvent(new Event("pointerup"));
    });

  test("hands focus back to the nearest focusable box around it once the pointer is released, not during a drag", () => {
    render(
      <div tabIndex={-1} data-testid="menu">
        <div>
          <PreviewFrame options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative />
        </div>
      </div>,
    );
    pressed();
    // The preview ends a drag when its document loses focus.
    expect(document.activeElement).toBe(frame());
    released();
    expect(document.activeElement).toBe(screen.getByTestId("menu"));
    // A second press and release does the same.
    pressed();
    released();
    expect(document.activeElement).toBe(screen.getByTestId("menu"));
  });

  test("with no focusable box around it, lets go of focus once the pointer is released", () => {
    render(<PreviewFrame options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative />);
    // jsdom does not move focus out of an iframe on blur(); a browser does.
    const blur = vi.spyOn(frame(), "blur");
    pressed();
    expect(blur).not.toHaveBeenCalled();
    released();
    expect(blur).toHaveBeenCalled();
  });

  test("a frame that is not decorative keeps the focus a press gave it", () => {
    render(
      <div tabIndex={-1}>
        <PreviewFrame options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} />
      </div>,
    );
    pressed();
    released();
    expect(document.activeElement).toBe(frame());
  });

  test("watches the page the frame shows when pressed, not a page it showed before (the blank one before Bevy loads)", () => {
    render(
      <div tabIndex={-1} data-testid="menu">
        <PreviewFrame options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative />
      </div>,
    );
    // contentWindow is one proxy for every page the frame loads; listeners live on the page loaded at the time.
    let page = new EventTarget();
    const proxy = {
      addEventListener: (...a: Parameters<EventTarget["addEventListener"]>) => page.addEventListener(...a),
      removeEventListener: (...a: Parameters<EventTarget["removeEventListener"]>) => page.removeEventListener(...a),
    };
    Object.defineProperty(frame(), "contentWindow", { configurable: true, get: () => proxy });
    // The window blurs while the blank page is up (the visitor switched tabs), then the preview's page loads.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    page = new EventTarget();
    pressed();
    act(() => {
      page.dispatchEvent(new Event("pointerup"));
    });
    expect(document.activeElement).toBe(screen.getByTestId("menu"));
  });

  test("watches the preview's page from its load as well, for a press that comes with no blur of this page first", () => {
    render(
      <div tabIndex={-1} data-testid="menu">
        <PreviewFrame options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative />
      </div>,
    );
    let page = new EventTarget();
    const proxy = {
      addEventListener: (...a: Parameters<EventTarget["addEventListener"]>) => page.addEventListener(...a),
      removeEventListener: (...a: Parameters<EventTarget["removeEventListener"]>) => page.removeEventListener(...a),
    };
    Object.defineProperty(frame(), "contentWindow", { configurable: true, get: () => proxy });
    // The window blurs while the blank page is up (the visitor switched apps); the preview's page loads meanwhile.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    page = new EventTarget();
    act(() => {
      frame().dispatchEvent(new Event("load"));
    });
    // Back by clicking the avatar directly: the frame takes focus with no blur of this page.
    act(() => {
      frame().focus();
      page.dispatchEvent(new Event("pointerup"));
    });
    expect(document.activeElement).toBe(screen.getByTestId("menu"));
  });

  test("a concealed decorative frame takes no pointer, so a press on the picture under it does nothing; a concealed Shop frame keeps it", () => {
    // jsdom applies no CSS modules: the rule is read from the stylesheet
    const css = readFileSync(join(__dirname, "PreviewFrame.module.css"), "utf8");
    expect(css).toMatch(/\.frame\[data-concealed\]\[data-decorative\]\s*\{[^}]*pointer-events:\s*none\b/);
    expect(/\.frame\[data-concealed\]\s*\{([^}]*)\}/.exec(css)?.[1]).not.toMatch(/pointer-events/);
  });

  test("turning decorative on or off keeps the mounted frame where it is, with no pause and no update", () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "moveBefore");
    Object.defineProperty(Element.prototype, "moveBefore", { configurable: true, value: Node.prototype.insertBefore });
    try {
      const host = (decorative: boolean) => (
        <ItemPreviewSession>
          <PreviewFrame detailAccount={null} options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative={decorative} />
        </ItemPreviewSession>
      );
      const view = render(host(true));
      const first = frame();
      fromPreview({ type: "ready" }, BEVY());
      fromPreview({ type: "load", payload: { renderer: "bevy" } }, BEVY());
      const parent = first.parentElement;
      const posted = vi.spyOn(first.contentWindow!, "postMessage");
      view.rerender(host(false));
      expect(frame()).toBe(first);
      expect(first.parentElement).toBe(parent);
      expect([first.hasAttribute("tabindex"), first.hasAttribute("aria-hidden"), first.hasAttribute("data-decorative")]).toEqual([false, false, false]);
      view.rerender(host(true));
      expect([first.getAttribute("tabindex"), first.getAttribute("aria-hidden"), first.hasAttribute("data-decorative")]).toEqual(["-1", "true", true]);
      expect(posted).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(Element.prototype, "moveBefore", original);
      else Reflect.deleteProperty(Element.prototype, "moveBefore");
    }
  });

  test("a parked frame taken over by the next host carries that host's attributes, decorative or not", () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "moveBefore");
    Object.defineProperty(Element.prototype, "moveBefore", { configurable: true, value: Node.prototype.insertBefore });
    try {
      const host = (decorative: boolean | null) => (
        <ItemPreviewSession>
          {decorative === null ? null : (
            <PreviewFrame detailAccount={null} options={OUTFIT} onLoad={vi.fn()} onError={vi.fn()} decorative={decorative} />
          )}
        </ItemPreviewSession>
      );
      const view = render(host(true));
      const first = frame();
      const draws = () => {
        fromPreview({ type: "ready" }, BEVY());
        fromPreview({ type: "load", payload: { renderer: "bevy" } }, BEVY());
      };
      draws();
      expect([first.getAttribute("tabindex"), first.getAttribute("aria-hidden"), first.hasAttribute("data-decorative")]).toEqual(["-1", "true", true]);
      view.rerender(host(null));
      view.rerender(host(false));
      expect(frame()).toBe(first);
      expect([first.hasAttribute("tabindex"), first.hasAttribute("aria-hidden"), first.hasAttribute("data-decorative")]).toEqual([false, false, false]);
      fromPreview({ type: "load", payload: { renderer: "bevy" } }, BEVY());
      view.rerender(host(null));
      view.rerender(host(true));
      expect(frame()).toBe(first);
      expect([first.getAttribute("tabindex"), first.getAttribute("aria-hidden"), first.hasAttribute("data-decorative")]).toEqual(["-1", "true", true]);
    } finally {
      if (original) Object.defineProperty(Element.prototype, "moveBefore", original);
      else Reflect.deleteProperty(Element.prototype, "moveBefore");
    }
  });
});
