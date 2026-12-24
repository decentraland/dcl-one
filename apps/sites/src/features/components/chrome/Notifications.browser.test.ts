// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/components/chrome/notifications.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
type Layout = { panel: Box; bar: Box; bell: Box; close: Box; title: { size: string; weight: string } };

const PANEL = "header dialog[open]";

async function at(width: number, height: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.until(`document.querySelector(${JSON.stringify(PANEL)})`);
  await page.evaluate("document.fonts.ready.then(() => true)");
  return page.evaluate<Layout>(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } };
    const panel = document.querySelector(${JSON.stringify(PANEL)});
    const title = getComputedStyle(panel.querySelector("h2"));
    return {
      panel: box(panel),
      bar: box(document.querySelector("header")),
      bell: box(document.querySelector('header nav button[aria-label^="Notifications"]')),
      close: box(panel.querySelector('button[aria-label="Close"]')),
      title: { size: title.fontSize, weight: title.fontWeight },
    };
  })()`);
}

describe("the notifications panel on a 1440px desktop", () => {
  let layout: Layout;
  beforeAll(async () => {
    layout = await at(1440, 900);
  }, 60_000);

  it("hangs 420px wide under the bell, ending at its right edge, instead of sitting in the middle of the page", () => {
    expect(layout.panel.width).toBe(420);
    expect(layout.panel.top).toBeGreaterThan(layout.bell.bottom);
    expect(layout.panel.right).toBeGreaterThanOrEqual(layout.bell.right);
    expect(layout.panel.right - layout.bell.right).toBeLessThan(24);
    expect(layout.panel.left).toBeGreaterThan(1440 / 2);
  });

  it("titles it in heading/4 and keeps the close out of sight", () => {
    expect(layout.title).toEqual({ size: "20px", weight: "600" });
    expect(layout.close.width).toBeLessThanOrEqual(1);
  });
});

describe("the notifications panel on a 390px phone", () => {
  let layout: Layout;
  beforeAll(async () => {
    layout = await at(390, 780);
  }, 60_000);

  it("fills the screen under the bar, as Figma's 390x780 viewport=mobile does", () => {
    expect(layout.panel).toMatchObject({ left: 0, width: 390, bottom: 780 });
    expect(Math.abs(layout.panel.top - layout.bar.bottom)).toBeLessThanOrEqual(1);
  });

  it("shows the 30px close inside it", () => {
    expect(layout.close.width).toBe(30);
    expect(layout.close.height).toBe(30);
    expect(layout.close.right).toBeLessThanOrEqual(390 - 16);
  });
});

const BELL = 'header nav button[aria-label^="Notifications"]';
const isOpen = () => page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(PANEL)}))`);
const isModal = () => page.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(PANEL)})?.matches(":modal"))`);
// Where the focus is: "bell", "panel" (inside the open panel), "body", or "page" (any other control).
const focus = () =>
  page.evaluate<string>(`(() => {
    const el = document.activeElement;
    if (el === document.querySelector(${JSON.stringify(BELL)})) return "bell";
    if (el?.closest(${JSON.stringify(PANEL)})) return "panel";
    return !el || el === document.body ? "body" : "page";
  })()`);

async function key(name: "Tab" | "Escape", shift = false) {
  const code = name === "Tab" ? 9 : 27;
  const modifiers = shift ? 8 : 0;
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: name, code: name, windowsVirtualKeyCode: code, modifiers });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code, modifiers });
  await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
}

/** The page at `width` with the panel closed, then the bell pressed: the bell is the panel's opener. */
async function openFromBell(width: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.evaluate("(location.hash = 'closed', location.reload(), true)");
  await page.until(`document.querySelector(${JSON.stringify(BELL)}) && !document.querySelector(${JSON.stringify(PANEL)})`);
  await page.press(await page.center(BELL));
  await page.until(`document.querySelector(${JSON.stringify(PANEL)})`);
}

describe("the notifications panel and the keyboard on a 1440px desktop", () => {
  it("stays a panel under the bell, not a modal", async () => {
    await openFromBell(1440);
    expect(await isModal()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("takes Tab through its own controls, then closes once the focus leaves it, leaving the focus where it went", async () => {
    await openFromBell(1440);
    const seen: string[] = [];
    for (let n = 0; n < 12 && (await isOpen()); n++) {
      await key("Tab");
      seen.push(await focus());
    }
    expect(seen[0]).toBe("panel");
    expect(await isOpen()).toBe(false);
    expect(seen.at(-1)).toBe("page");
  }, 60_000);

  it("closes when Shift+Tab leaves the bell, leaving the focus on the control before it", async () => {
    await openFromBell(1440);
    await key("Tab", true);
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("page");
  }, 60_000);

  it("closes on Escape from inside it and gives the focus back to the bell", async () => {
    await openFromBell(1440);
    await key("Tab");
    expect(await focus()).toBe("panel");
    await key("Escape");
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("keeps Escape working after a press on a part of it that takes no focus", async () => {
    await openFromBell(1440);
    await page.press(await page.center(`${PANEL} h2`));
    expect(await focus()).toBe("panel");
    await key("Escape");
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("gives the bell the focus when a press inside it leaves the focus on the page, so Escape still closes it", async () => {
    await openFromBell(1440);
    // Chromium focuses the dialog on such a press; this is the browser that leaves the focus on the page.
    await page.evaluate(`(document.querySelector(${JSON.stringify(`${PANEL} h2`)}).addEventListener("mousedown", (event) => {
      event.preventDefault();
      document.activeElement.blur();
    }), true)`);
    await page.press(await page.center(`${PANEL} h2`));
    await page.until(`document.activeElement === document.querySelector(${JSON.stringify(BELL)})`);
    expect(await isOpen()).toBe(true);
    await key("Escape");
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("gives the bell the focus when that press ends outside it, as a text selection dragged out does", async () => {
    await openFromBell(1440);
    await page.evaluate(`document.addEventListener("mousedown", (event) => {
      event.preventDefault();
      document.activeElement.blur();
    }, { capture: true, once: true })`);
    const title = await page.center(`${PANEL} h2`);
    const outside = { x: 200, y: 600 };
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount: 1, ...title });
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", ...outside });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...outside });
    await page.until(`document.activeElement === document.querySelector(${JSON.stringify(BELL)})`);
    expect(await isOpen()).toBe(true);
    await key("Escape");
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("closes on a press outside it", async () => {
    await openFromBell(1440);
    await page.press({ x: 200, y: 600 });
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    expect(await isOpen()).toBe(false);
  }, 60_000);
});

describe("the notifications panel between 768 and 1023px", () => {
  it("is a nonmodal card under the bar, 16px from each side, with the focus left on the bell", async () => {
    await openFromBell(900);
    expect(await isModal()).toBe(false);
    expect(await focus()).toBe("bell");
    const box = await page.evaluate<Box>(`(() => { const r = document.querySelector(${JSON.stringify(PANEL)}).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } })()`);
    expect(box.left).toBeCloseTo(16, 0);
    expect(box.right).toBeCloseTo(900 - 16, 0);
  }, 60_000);
});

describe("the notifications panel and the keyboard on a 390px phone", () => {
  it("opens as a modal and moves the focus into it", async () => {
    await openFromBell(390);
    expect(await isModal()).toBe(true);
    expect(await focus()).toBe("panel");
  }, 60_000);

  it.each([false, true])("keeps Tab (shift: %s) off the page it covers", async (shift) => {
    await openFromBell(390);
    for (let n = 0; n < 10; n++) {
      await key("Tab", shift);
      expect(["panel", "body"]).toContain(await focus());
      expect(await isOpen()).toBe(true);
    }
  }, 60_000);

  it("closes on a tap on the bar above it, where the bell is, and gives the focus back to the bell", async () => {
    await openFromBell(390);
    await page.press(await page.center(BELL));
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("closes on Escape and gives the focus back to the bell", async () => {
    await openFromBell(390);
    await key("Escape");
    expect(await isOpen()).toBe(false);
    expect(await focus()).toBe("bell");
  }, 60_000);

  it("closes from its close and gives the focus back to the bell", async () => {
    await openFromBell(390);
    await page.press(await page.center(`${PANEL} button[aria-label="Close"]`));
    await page.until(`!document.querySelector(${JSON.stringify(PANEL)})`);
    expect(await focus()).toBe("bell");
  }, 60_000);
});

describe("the notifications panel when the window crosses 768px while it is open", () => {
  const resize = (width: number) =>
    page.send("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: false });

  it.each(["the bell", "the panel"])(
    "becomes a modal on the narrow side and a panel again on the wide side, with the focus from %s back on the bell",
    async (start) => {
      await openFromBell(1440);
      if (start === "the panel") {
        await key("Tab");
        expect(await focus()).toBe("panel");
      }
      await resize(390);
      await page.until(`document.querySelector(${JSON.stringify(PANEL)})?.matches(":modal")`);
      expect(await focus()).toBe("panel");
      await resize(1440);
      await page.until(`document.querySelector(${JSON.stringify(PANEL)}) && !document.querySelector(${JSON.stringify(PANEL)}).matches(":modal")`);
      expect(await isOpen()).toBe(true);
      expect(await focus()).toBe("bell");
      await key("Escape");
      expect(await isOpen()).toBe(false);
      expect(await focus()).toBe("bell");
    },
    60_000,
  );
});

describe("managing the latest notifications", () => {
  it.each([320, 390, 1440])("keeps the last row reachable and supports read actions at %ipx", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 1, mobile: false });
    await page.load();
    await page.evaluate("(location.hash = 'long', location.reload(), true)");
    await page.until('document.querySelectorAll("dialog li").length === 50');
    const one = 'dialog li button[aria-label^="Mark as read"]';
    await page.press(await page.center(one));
    await page.until('document.querySelectorAll("dialog li[data-unread]").length === 33');
    expect(await page.evaluate(`(() => {
      const area = document.querySelector('dialog [role="region"]');
      area.scrollTop = area.scrollHeight;
      return area.scrollWidth <= area.clientWidth &&
        area.querySelector("li:last-child").getBoundingClientRect().bottom <= area.getBoundingClientRect().bottom + 1;
    })()`)).toBe(true);
    await page.press(await page.center("dialog header button:not([aria-label])"));
    await page.until('document.querySelector("dialog[open]") && !document.querySelector("dialog li[data-unread]")');
    expect(await page.evaluate('document.querySelectorAll("dialog li").length')).toBe(50);
  }, 60_000);
});
