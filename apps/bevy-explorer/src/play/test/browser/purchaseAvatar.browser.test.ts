// @vitest-environment node
// The purchase dialog's avatar window over the page under it: the dialog is cut open where the engine's avatar shows,
// yet a press there still lands on the dialog, never on the page under it, and an emote's STOP still takes its own. A drag
// there turns the avatar and the wheel zooms it, passed to the app from the dialog; until then a hint says so, drawn in
// the dialog, and a drag that starts on it turns the avatar too.
// jsdom has no layout or hit-testing, so this drives Chrome or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";

const page = browserPage("/test/browser/purchaseAvatar.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem"],
  prebundle: ["react/jsx-runtime", "viem"],
});
const { evaluate, until } = page;
/** STOP / PLAY, found in the page by its label (it carries no pressed state). */
const PLAY_BUTTON = "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Stop' || b.textContent === 'Play')";
beforeAll(async () => {
  await page.open();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await until("window.renderPurchase");
  await evaluate("window.renderPurchase('emote')");
  // STOP shows once the avatar is drawn, as the window opens.
  await until(`(${PLAY_BUTTON})?.textContent === 'Stop'`);
}, 120_000);
afterAll(page.close);

type Box = { x: number; y: number; width: number; height: number };
/** The avatar window: the box STOP stands in. */
const avatarWindow = () =>
  evaluate<Box>(`(() => { const r = (${PLAY_BUTTON}).parentElement.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`);
/** STOP / PLAY's own box. */
const playButton = () =>
  evaluate<Box>(`(() => { const r = (${PLAY_BUTTON}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()`);
/** What the pointer reaches at a point: the overlay itself, the page under it, or what in the dialog. */
const hit = (x: number, y: number) =>
  evaluate<string>(`(() => { const el = document.elementFromPoint(${x}, ${y}); return el.hasAttribute('data-shell-dialog') ? 'overlay' : el.id === 'app' ? 'app' : el.closest('button') === (${PLAY_BUTTON}) ? 'stop' : el.closest('[role=dialog]') ? 'dialog' : el.tagName.toLowerCase() })()`);
const frames = () => evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
async function press(x: number, y: number): Promise<void> {
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
    await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
}

describe("the purchase dialog's avatar window", () => {
  it("is cut out of the dialog's scrim and card, the overlay left whole over the page", async () => {
    const w = await avatarWindow();
    const at = { x: w.x + w.width / 2, y: w.y + 60 };
    // Neither the card nor the scrim is there to hit: the window is open...
    expect(await hit(at.x, at.y)).toBe("overlay");
    // ...and the card around it is still the card.
    expect(await hit(w.x + w.width + 40, w.y + 60)).toBe("dialog");
  });

  it("keeps a real press in the window off the page under the dialog", async () => {
    const w = await avatarWindow();
    await press(w.x + w.width / 2, w.y + 60);
    expect(await evaluate("window.pressedOn")).toBe("overlay");
    expect(await evaluate("window.appPresses")).toBe(0);
  });

  it("leaves STOP drawn and pressed in the dialog, inside the window", async () => {
    const stop = await playButton();
    const at = { x: stop.x + stop.width / 2, y: stop.y + stop.height / 2 };
    expect(await hit(at.x, at.y)).toBe("stop");
    await press(at.x, at.y);
    expect(await evaluate("window.playing")).toBe(false);
    expect(await evaluate("window.appPresses")).toBe(0);
  });

  it("draws the hint in the dialog over STOP, turns the avatar with a real drag that starts on it, then opens its box", async () => {
    const at = await evaluate<{ x: number; y: number; over: number }>(`(() => {
      const r = document.querySelector('span[data-over-play]').getBoundingClientRect();
      const stop = (${PLAY_BUTTON}).getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, over: stop.top - r.bottom };
    })()`);
    expect(at.over).toBe(8);
    const underHint = `document.elementFromPoint(${at.x}, ${at.y}) === (${PLAY_BUTTON}).parentElement`;
    // Its box is shut again in the cut, and it takes no press: the window under it is what the pointer reaches.
    expect(await evaluate(underHint)).toBe(true);
    await evaluate("window.hands = []");
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, button: "none", buttons: 0 });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 3; step++) {
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x + step * 10, y: at.y, button: "left", buttons: 1 });
      await frames();
    }
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x + 30, y: at.y, button: "left", buttons: 0, clickCount: 1 });
    await frames();
    const hands = await evaluate<Array<{ kind: string; dx: number }>>("window.hands");
    expect(hands.every((h) => h.kind === "drag")).toBe(true);
    expect(hands.reduce((total, h) => total + h.dx, 0)).toBe(30);
    expect(await evaluate("window.appPresses")).toBe(0);
    // turned once: no hint, and the window is open where it was
    expect(await evaluate("document.querySelector('span[data-over-play]') == null")).toBe(true);
    expect(await hit(at.x, at.y)).toBe("overlay");
  });

  it("turns the avatar with a real drag in the window, and keeps it off the page under the dialog", async () => {
    const w = await avatarWindow();
    const from = { x: w.x + w.width / 2 - 40, y: w.y + 80 };
    await evaluate("window.hands = []");
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...from, button: "none", buttons: 0 });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 6; step++) {
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x + step * 10, y: from.y, button: "left", buttons: 1 });
      await frames();
    }
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x + 60, y: from.y, button: "left", buttons: 0, clickCount: 1 });
    await frames();
    const hands = await evaluate<Array<{ kind: string; dx: number; seconds: number }>>("window.hands");
    expect(hands.length).toBeGreaterThan(0);
    expect(hands.every((h) => h.kind === "drag" && h.seconds > 0)).toBe(true);
    expect(hands.reduce((total, h) => total + h.dx, 0)).toBe(60);
    expect(await evaluate("window.appPresses")).toBe(0);
  });

  it("zooms the avatar with the real wheel toward the pointer, and keeps the wheel from the page", async () => {
    const w = await avatarWindow();
    const at = { x: w.x + w.width / 2, y: w.y + w.height / 4 };
    await evaluate("window.hands = []");
    await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX: 0, deltaY: -200 });
    await frames();
    const hands = await evaluate<Array<{ kind: string; zoom: number; anchor: number }>>("window.hands");
    expect(hands).toHaveLength(1);
    expect(hands[0]!.kind).toBe("zoom");
    expect(hands[0]!.zoom).toBeCloseTo(Math.exp(0.3), 6);
    expect(hands[0]!.anchor).toBeCloseTo(0.25, 2);
    expect(await evaluate("window.wheelKept")).toBe(true);
  });

  it("draws STOP's keyboard focus ring inside its own box, which the cut leaves drawn", async () => {
    const stop = await playButton();
    const clip = { ...stop, scale: 1 };
    const shot = async () => ((await page.send("Page.captureScreenshot", { format: "png", clip })) as { data: string }).data;
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await evaluate("document.activeElement?.blur()");
    await frames();
    const atRest = await shot();
    // To the control before it and back, by the keyboard.
    await evaluate(`(${PLAY_BUTTON}).focus()`);
    for (const modifiers of [8, 0])
      for (const type of ["keyDown", "keyUp"])
        await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers });
    await frames();
    expect(
      await evaluate<{ stop: boolean; visible: boolean; ring: string; inside: boolean }>(`(() => {
        const el = document.activeElement;
        const s = getComputedStyle(el);
        return {
          stop: el === (${PLAY_BUTTON}),
          visible: el.matches(':focus-visible'),
          ring: s.outlineStyle + ' ' + s.outlineWidth,
          inside: parseFloat(s.outlineOffset) + parseFloat(s.outlineWidth) <= 0,
        };
      })()`),
    ).toEqual({ stop: true, visible: true, ring: "solid 2px", inside: true });
    // ...and it is there to see: the box STOP keeps out of the cut looks different focused.
    expect(await shot()).not.toBe(atRest);
    expect(await hit(stop.x + stop.width / 2, stop.y + stop.height / 2)).toBe("stop");
    await evaluate("document.activeElement?.blur()");
  });
});

// The compact Preview dialog, so it stands clear of a 1080px window's edges: 40px above and below, the panel 24px under
// the header, the payment options 16px under the panel and 54px each, the CTAs 24px under them. Measured between boxes,
// so no font's metrics move it.
describe("the purchase dialog with its payment options", () => {
  it("is laid out compact", async () => {
    await evaluate("window.showMethod()");
    await until("document.querySelector('[role=dialog] [aria-label=\"Payment method\"]') != null");
    const at = await evaluate<{ pad: [number, number]; underHeader: number; underPanel: number; underOptions: number; options: number[] }>(`(() => {
      const dialog = document.querySelector('[role=dialog]');
      const scroll = dialog.querySelector(':scope > div');
      const header = dialog.querySelector('h2').parentElement;
      const panel = header.nextElementSibling;
      const options = dialog.querySelector('[aria-label="Payment method"]');
      const actions = dialog.querySelector('[data-dialog-actions]');
      const r = (el) => el.getBoundingClientRect();
      const cs = getComputedStyle(scroll);
      return {
        pad: [parseFloat(cs.paddingTop), parseFloat(cs.paddingBottom)],
        underHeader: r(panel).top - r(header).bottom,
        underPanel: r(options).top - r(panel).bottom,
        underOptions: r(actions).top - r(options).bottom,
        options: [...options.querySelectorAll('label')].map((l) => r(l).height),
      };
    })()`);
    expect(at.pad).toEqual([40, 40]);
    expect(at.underHeader).toBe(24);
    expect(at.underPanel).toBe(16);
    expect(at.underOptions).toBe(24);
    expect(at.options).toEqual([54, 54]);
  });

  it("gives a long name two lines on the card, which has no price beside the options, and keeps the panel's height", async () => {
    const LONG = "Golden Christmas Hat of the Winter Festival Limited Edition";
    const measure = () =>
      evaluate<{ name: number; clamped: boolean; panel: number; price: boolean; balance: boolean }>(`(() => {
        const dialog = document.querySelector('[role=dialog]');
        const card = dialog.querySelector('[role=group]');
        const name = card.querySelector('[title]');
        return {
          name: name.getBoundingClientRect().height,
          clamped: name.scrollHeight > name.clientHeight + 1,
          panel: dialog.querySelector('h2').parentElement.nextElementSibling.getBoundingClientRect().height,
          price: card.textContent.includes('Price'),
          balance: dialog.textContent.includes('Your Balance'),
        };
      })()`);
    const short = await measure();
    expect(short.clamped).toBe(false);
    await evaluate(`window.showMethod(${JSON.stringify(LONG)})`);
    await until(`document.querySelector('[role=dialog] [role=group]')?.getAttribute('aria-label') === ${JSON.stringify(LONG)}`);
    const long = await measure();
    // Two lines (the text's 2px top padding counted once), the rest cut off at the second.
    expect(long.name).toBeCloseTo(2 * short.name - 2, 0);
    expect(long.clamped).toBe(true);
    expect(long.panel).toBe(504);
    expect(long.price).toBe(false);
    expect(long.balance).toBe(false);
  });
});
