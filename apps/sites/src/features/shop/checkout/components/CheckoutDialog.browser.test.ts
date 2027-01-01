// @vitest-environment node
// The checkout dialogs' shell in a real browser (checkoutDialog.browser.tsx): `Modal`'s native modal dialog keeps Tab
// inside and the page inert, and the shell puts a focus lost by its own screens back on the dialog before the next key,
// but never takes it from a dialog opened above it, whichever comes first in the page. jsdom has no top layer and no
// inert page, so these run in Chrome or Chromium.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../test-utils/browser/harness";

const page = browserPage("/src/features/shop/checkout/components/checkoutDialog.browser.tsx", {
  // library/ has no node_modules: viem and zod resolve to Sites' copies. The kit's module reaches @dcl/schemas, which
  // ships CommonJS.
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "react-router", "@tanstack/react-query", "viem", "zod", "@dcl/schemas"],
});
beforeAll(async () => {
  await page.open();
  await page.load();
}, 120_000);
afterAll(page.close);

let loads = 0;

/** Loads the fixture with `extra` (such as `busy=1`), as a new document, and opens the checkout from Buy now. */
async function open(extra = "") {
  const state = `${extra}&load=${++loads}`;
  await page.evaluate(`(sessionStorage.setItem("fixture", ${JSON.stringify(state)}), true)`);
  await page.load();
  await page.until(`document.documentElement.dataset.fixture === ${JSON.stringify(state)}`);
  await page.press(await page.center("[data-testid=buy-now]"));
  await page.until("document.querySelector('[data-testid=checkout]')?.open === true");
}

/** The focused element: its test id, or its tag and accessible label. */
const focused = () =>
  page.evaluate<string>(
    "(() => { const a = document.activeElement; return a ? (a.dataset.testid ?? [a.tagName.toLowerCase(), a.getAttribute('aria-label') ?? ''].join(' ').trim()) : 'none' })()",
  );
const closes = () => page.evaluate<string | null>("document.documentElement.dataset.closed ?? null");
const isOpen = () => page.evaluate<boolean>("document.querySelector('[data-testid=checkout]')?.open === true");

async function key(name: "Tab" | "Escape", shift = false) {
  const codes = { Tab: 9, Escape: 27 };
  const event = { key: name, code: name, windowsVirtualKeyCode: codes[name], modifiers: shift ? 8 : 0 };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

describe("the checkout dialog's name and first focus", () => {
  it("takes the focus as it opens, and is named by its title and what is bought, the title drawn once", async () => {
    await open();
    expect(await focused()).toBe("checkout");
    // The name the browser computes for assistive technology, read from its accessibility tree.
    await page.send("Accessibility.enable");
    const tree = (await page.send("Accessibility.getFullAXTree")) as { nodes: { ignored?: boolean; role?: { value?: string }; name?: { value?: string } }[] };
    expect(tree.nodes.filter((node) => !node.ignored && node.role?.value === "dialog").map((node) => node.name?.value)).toEqual(["Buy Item — Nacho Hat"]);
    const name = await page.evaluate<{ labelled: string; title: string; drawn: number }>(`(() => {
      const dialog = document.querySelector("[data-testid=checkout]");
      const title = document.getElementById(dialog.getAttribute("aria-labelledby"));
      const drawn = [...dialog.querySelectorAll("*")].filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.includes("Buy Item")) && el.getClientRects().length > 0 && getComputedStyle(el).clipPath === "none").length;
      return { labelled: title.textContent, title: title.tagName, drawn };
    })()`);
    expect(name).toEqual({ labelled: "Buy Item — Nacho Hat", title: "H2", drawn: 1 });
  }, 30_000);
});

describe("the checkout dialog's focus", () => {
  it("hands the focus of a pack its own press disables back to the dialog, and Tab goes on inside the dialog", async () => {
    await open();
    await page.press(await page.center("[data-testid=pack]"));
    await page.until("document.querySelector('[data-testid=pack]').disabled");
    // Repaired before any key, though only the pack's own component drew again.
    expect(await focused()).toBe("checkout");
    await key("Tab");
    expect(await focused()).toBe("button Close");
    await key("Tab", true);
    expect(await focused()).toBe("cancel");
  }, 30_000);

  it("hands the focus of a network switch its own press removes back to the dialog", async () => {
    await open();
    await page.press(await page.center("[data-testid=switch]"));
    await page.until("document.querySelector('[data-testid=switch]') === null");
    expect(await focused()).toBe("checkout");
    await key("Tab");
    expect(await focused()).toBe("button Close");
  }, 30_000);

  it("keeps Tab and Shift+Tab on its own controls, never the page's", async () => {
    await open();
    const seen = new Set<string>();
    for (let n = 0; n < 6; n++) {
      await key("Tab");
      seen.add(await focused());
    }
    for (let n = 0; n < 6; n++) {
      await key("Tab", true);
      seen.add(await focused());
    }
    expect([...seen].sort()).toEqual(["button Close", "cancel", "pack", "switch"]);
  }, 30_000);

  it("keeps Tab and Shift+Tab on the dialog while a purchase runs and it has no control at all", async () => {
    await open("busy=1");
    expect(await page.evaluate<number>("document.querySelector('[data-testid=checkout]').querySelectorAll('button').length")).toBe(0);
    await key("Tab");
    expect(await focused()).toBe("checkout");
    await key("Tab", true);
    expect(await focused()).toBe("checkout");
  }, 30_000);

  it.each(["above", "before"])("never takes the focus back from a wallet's dialog opened over it (drawn %s it)", async (where) => {
    await open(`wallet=${where}`);
    await page.press(await page.center("[data-testid=open-wallet]"));
    await page.until("document.querySelector('[data-testid=wallet]')?.open === true");
    // While the wallet's control is there, the focus is the wallet's.
    expect(await page.evaluate<boolean>("document.querySelector('[data-testid=wallet]').contains(document.activeElement)")).toBe(true);
    await page.press(await page.center("[data-testid=approve]"));
    // The wallet's Approve went and the checkout's network switch with it, in the same render.
    await page.until("document.querySelector('[data-testid=approve]') === null && document.querySelector('[data-testid=switch]') === null");
    expect(await page.evaluate<boolean>("document.querySelector('[data-testid=checkout]').contains(document.activeElement)")).toBe(false);
    expect(await focused()).not.toBe("checkout");
  }, 30_000);
});

describe("a wallet's dialog opened from inside the checkout", () => {
  it("keeps its own Tab and Shift+Tab, which the checkout does not take, though React brings them to it", async () => {
    await open("nested=1");
    await page.press(await page.center("[data-testid=open-nested]"));
    await page.until("document.querySelector('[data-testid=nested-wallet]')?.open === true");
    await page.evaluate("(document.querySelector('[data-testid=nested-approve]').focus(), true)");
    expect(await focused()).toBe("nested-approve");
    await key("Tab");
    expect(await focused()).toBe("nested-reject");
    await key("Tab", true);
    expect(await focused()).toBe("nested-approve");
  }, 30_000);
});

describe("the checkout dialog while a purchase shows its steps", () => {
  it("keeps the focus as it changes shape, is closed by its close button alone, and still returns the focus to Buy now", async () => {
    await open("steps=1");
    await page.evaluate("(window.before = document.querySelector('[data-testid=checkout]'), true)");
    await page.press(await page.center("[data-testid=start-steps]"));
    await page.until("document.querySelector('[data-testid=end-steps]') !== null");
    // The same dialog, never closed and opened again.
    expect(await page.evaluate<boolean>("window.before === document.querySelector('[data-testid=checkout]') && window.before.open")).toBe(true);
    expect(await focused()).toBe("checkout");
    await key("Escape");
    await page.press({ x: 4, y: 4 });
    expect(await page.evaluate<string | null>("document.documentElement.dataset.closed ?? null")).toBeNull();
    await page.press(await page.center("[data-testid=end-steps]"));
    await page.until("document.querySelector('[data-testid=start-steps]') !== null");
    expect(await focused()).toBe("checkout");
    await key("Escape");
    await page.until("document.documentElement.dataset.closed === '1'");
    expect(await focused()).toBe("buy-now");
  }, 30_000);
});

describe("the checkout dialog's buttons in a short window", () => {
  it("scrolls the card, its buttons last and reachable, over the card's own surface", async () => {
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 480, deviceScaleFactor: 1, mobile: false });
    try {
      await open("long=1");
      const box = await page.evaluate<{ scrolls: boolean; sticky: string; background: string; reached: boolean; gap: number }>(`(() => {
        const dialog = document.querySelector("[data-testid=checkout]");
        const ctas = dialog.querySelector("[data-testid=buy]").parentElement;
        const scrolls = dialog.scrollHeight > dialog.clientHeight;
        dialog.scrollTop = dialog.scrollHeight;
        const card = dialog.getBoundingClientRect();
        const buy = dialog.querySelector("[data-testid=buy]").getBoundingClientRect();
        return {
          scrolls,
          sticky: getComputedStyle(ctas).position,
          background: getComputedStyle(ctas).backgroundColor,
          reached: buy.bottom <= card.bottom && buy.top >= card.top,
          gap: Math.round(card.bottom - buy.bottom),
        };
      })()`);
      expect(box).toEqual({ scrolls: true, sticky: "static", background: "rgba(0, 0, 0, 0)", reached: true, gap: 16 });
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("a row whose label is too long to share a phone's row", () => {
  type Fit = { label: string; inside: boolean; stacked: boolean; first: string; firstInDocument: string; reached: boolean };
  /** Each control's label within its own box, the two one over the other with the main one first, both reachable. */
  const fit = () =>
    page.evaluate<Fit>(`(() => {
      const dialog = document.querySelector("[data-testid=checkout]");
      const long = dialog.querySelector("[data-testid=long]");
      const cancel = dialog.querySelector("[data-testid=cancel]");
      const inside = [long, cancel].every((control) => {
        const box = control.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(control);
        return [...range.getClientRects()].filter((r) => r.width > 0).every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5);
      });
      const a = long.getBoundingClientRect();
      const b = cancel.getBoundingClientRect();
      long.scrollIntoView({ block: "nearest" });
      const card = dialog.getBoundingClientRect();
      const now = long.getBoundingClientRect();
      return {
        label: long.textContent.trim(),
        inside,
        stacked: a.bottom <= b.top + 0.5,
        first: a.top < b.top ? "long" : "cancel",
        firstInDocument: long.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING ? "long" : "cancel",
        reached: now.top >= card.top && now.bottom <= card.bottom,
      };
    })()`);

  it.each([360, 390])("at %i px keeps every label inside its control, stacked with the main action first", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 640, deviceScaleFactor: 1, mobile: false });
    try {
      const seen: Fit[] = [];
      for (const which of ["switch", "switching", "tx"]) {
        await open(`labels=${which}`);
        seen.push(await fit());
      }
      expect(seen).toEqual([
        { label: "Switch to Ethereum", inside: true, stacked: true, first: "long", firstInDocument: "long", reached: true },
        { label: "Confirm in your wallet…", inside: true, stacked: true, first: "long", firstInDocument: "long", reached: true },
        { label: "View transaction", inside: true, stacked: true, first: "long", firstInDocument: "long", reached: true },
      ]);
      expect(await page.evaluate<string>("document.querySelector('[data-testid=long]').tagName")).toBe("A");
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 60_000);

  it.each([360, 390])("at %i px keeps Buy Credits beside Cancel, both labels inside their controls", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 640, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=credits");
      expect(await fit()).toEqual({ label: "Buy Credits", inside: true, stacked: false, first: "cancel", firstInDocument: "cancel", reached: true });
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);

  it("follows the order on screen with Tab and Shift+Tab, and keeps the focus on its button as the width changes", async () => {
    const size = (width: number) => page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    const walk = async (back: boolean) => {
      const seen: string[] = [];
      for (let n = 0; n < 6; n++) {
        await key("Tab", back);
        const at = await focused();
        if (at === "long" || at === "cancel") seen.push(at);
      }
      return seen.slice(0, 2);
    };
    try {
      await size(390);
      await open("labels=switch");
      expect(await walk(false)).toEqual(["long", "cancel"]);
      await open("labels=switch");
      expect(await walk(true)).toEqual(["cancel", "long"]);
      for (const which of ["long", "cancel"]) {
        await page.evaluate(`(document.querySelector("[data-testid=${which}]").focus(), true)`);
        for (const [width, first] of [[1440, "cancel"], [390, "long"]] as const) {
          await size(width);
          await page.until(`document.querySelector("[data-testid=${first}]").nextElementSibling !== null`);
          expect(await focused()).toBe(which);
        }
      }
      await size(1440);
      await open("labels=switch");
      expect(await walk(false)).toEqual(["cancel", "long"]);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 60_000);

  it("keeps the two side by side on a desktop", async () => {
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=switch");
      expect(await fit()).toEqual({ label: "Switch to Ethereum", inside: true, stacked: false, first: "cancel", firstInDocument: "cancel", reached: true });
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("the no-funds screen's Credits packs", () => {
  type Packs = { rows: number; heights: number[]; inside: boolean };
  const packs = () =>
    page.evaluate<Packs>(`(() => {
      const labels = [...document.querySelectorAll("[data-testid=packs] label")];
      const tops = new Set(labels.map((l) => Math.round(l.getBoundingClientRect().top)));
      const inside = labels.every((l) => {
        const box = l.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(l);
        return [...range.getClientRects()].filter((r) => r.width > 0).every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5);
      });
      return { rows: tops.size, heights: [...new Set(labels.map((l) => Math.round(l.getBoundingClientRect().height)))], inside };
    })()`);

  it.each([
    [360, 2, 64],
    [390, 2, 64],
    [1440, 1, 84],
  ])("at %i px draws %i row(s) of %ipx packs, each pack's text inside it", async (width, rows, height) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=packs");
      expect(await packs()).toEqual({ rows, heights: [height], inside: true });
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("the success screen's purchased items", () => {
  it.each([
    [360, 1],
    [390, 3],
    [1440, 1],
    [1440, 5],
  ])("at %i px with %i items: every card whole and inside the card, 148px or two to a phone's row, labels clear of each other", async (width, n) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open(`labels=complete&n=${n}`);
      const got = await page.evaluate<{ sizes: number[]; rows: number; inside: boolean; labelsClear: boolean; names: string[]; actionsReachable: boolean }>(`(() => {
        const dialog = document.querySelector("[data-testid=checkout]");
        const box = dialog.getBoundingClientRect();
        const items = [...document.querySelectorAll("[data-testid=complete-lines] > li")];
        const cards = items.map((li) => li.firstElementChild.getBoundingClientRect());
        const labels = items.map((li) => [...li.children].filter((c) => c.getAttribute("aria-hidden") === "true").map((c) => c.getBoundingClientRect()));
        const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        const cta = document.querySelector("[data-testid=long]");
        cta.scrollIntoView({ block: "nearest" });
        const c = cta.getBoundingClientRect();
        return {
          sizes: [...new Set(cards.map((r) => Math.round(r.width) + "x" + Math.round(r.height)))],
          rows: new Set(cards.map((r) => Math.round(r.top))).size,
          inside: cards.every((r) => r.left >= box.left + 15.5 && r.right <= box.right - 15.5),
          labelsClear: labels.every((ls) => ls.length < 2 || !overlap(ls[0], ls[1])),
          names: items.map((li) => li.lastElementChild.textContent),
          actionsReachable: c.top >= 0 && c.bottom <= innerHeight,
        };
      })()`);
      const card = width >= 768 ? 148 : Math.floor((Math.min(width - 32, 560) - 32 - 12) / 2);
      expect(got.sizes).toEqual([`${Math.min(card, 148)}x${Math.min(card, 148)}`]);
      expect(got.rows).toBe(width >= 768 ? Math.ceil(n / 3) : Math.ceil(n / 2));
      expect(got.inside).toBe(true);
      expect(got.labelsClear).toBe(true);
      expect(got.names).toEqual(Array.from({ length: n }, (_, i) => (i === 0 ? "Item 1, × 3" : `Item ${i + 1}`)));
      expect(got.actionsReachable).toBe(true);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("the success screen's Try in world", () => {
  it.each([390, 1440])("at %i px centres its jump-in icon on its label's line, inside the button", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=complete&n=1");
      const got = await page.evaluate<{ offset: number; inside: boolean; icon: number; gap: number }>(`(() => {
        const button = document.querySelector("[data-testid=long]");
        const label = button.querySelector("span").getBoundingClientRect();
        const icon = button.querySelector("svg").getBoundingClientRect();
        const box = button.getBoundingClientRect();
        const mid = (r) => r.top + r.height / 2;
        return {
          offset: Math.abs(mid(icon) - mid(label)),
          inside: icon.left >= box.left && icon.right <= box.right && icon.top >= box.top && icon.bottom <= box.bottom,
          icon: Math.round(icon.width),
          gap: Math.round(icon.left - label.right),
        };
      })()`);
      expect(got.offset).toBeLessThanOrEqual(1);
      expect(got.inside).toBe(true);
      // Figma jump-in-button: 20px, 8px after the label.
      expect(got.icon).toBe(20);
      expect(got.gap).toBe(8);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("the processing screen's bar", () => {
  it("slides its band, and holds it still for a reader who asked for less motion", async () => {
    const read = () =>
      page.evaluate<{ name: string | null; now: string | null; animation: string }>(`(() => {
        const bar = document.querySelector("[role=progressbar]");
        const band = bar.querySelector("span > span");
        const label = document.getElementById(bar.getAttribute("aria-labelledby"));
        return { name: label && label.textContent, now: bar.getAttribute("aria-valuenow"), animation: getComputedStyle(band).animationName };
      })()`);
    await open("labels=processing");
    const moving = await read();
    expect(moving).toEqual({ name: "Completing transaction...", now: null, animation: expect.stringMatching(/progress-bar-slide/) });
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    try {
      expect((await read()).animation).toBe("none");
    } finally {
      await page.send("Emulation.setEmulatedMedia", { features: [] });
    }
  }, 30_000);
});

describe("a Credits pack's focus ring", () => {
  it.each([360, 390, 1440])("at %i px shows whole on every pack inside the scrolling body, the rows still on the card's edge", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=body-packs");
      const got = await page.evaluate<{ room: number[]; edges: number[]; overflow: boolean }>(`(() => {
        const card = document.querySelector("[data-testid=checkout]").getBoundingClientRect();
        const packs = document.querySelector("[data-testid=packs]");
        const body = packs.parentElement;
        const clip = body.getBoundingClientRect();
        const boxes = [...packs.children].map((pack) => pack.getBoundingClientRect());
        return {
          room: boxes.map((r) => Math.round(Math.min(r.left - clip.left, clip.right - r.right, r.top - clip.top, clip.bottom - r.bottom))),
          edges: [Math.round(Math.min(...boxes.map((r) => r.left)) - card.left), Math.round(card.right - Math.max(...boxes.map((r) => r.right)))],
          overflow: body.scrollWidth > body.clientWidth,
        };
      })()`);
      // The ring reaches 4px out: 2px wide, 2px away.
      expect(got.room.every((space) => space >= 4)).toBe(true);
      expect(got.edges).toEqual([16, 16]);
      expect(got.overflow).toBe(false);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("an item row's creator", () => {
  it("has a 20px picture 8px before the name", async () => {
    await open(`labels=asset&creator=0x${"a1".repeat(20)}`);
    await page.until("document.querySelector('[data-testid=asset]').textContent.includes('0xa1a1')");
    const got = await page.evaluate<{ size: number[]; gap: number; label: string | null }>(`(() => {
      const picture = document.querySelector("[data-testid=asset] [aria-hidden=true] [data-fallback]") ?? document.querySelector("[data-testid=asset] [data-fallback]");
      const slot = picture.parentElement;
      const r = picture.getBoundingClientRect();
      return { size: [Math.round(r.width), Math.round(r.height)], gap: Math.round(slot.nextElementSibling.getBoundingClientRect().left - r.right), label: picture.getAttribute("aria-label") };
    })()`);
    expect(got).toEqual({ size: [20, 20], gap: 8, label: null });
  }, 30_000);
});

describe("an item row with a long name", () => {
  it.each([360, 390, 1440])("at %i px cuts the name, never its units, and fills the row's height with the item-card", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=asset");
      const row = await page.evaluate<{ cut: boolean; units: string; unitsInside: boolean; card: { w: number; h: number; row: number } }>(`(() => {
        const asset = document.querySelector("[data-testid=asset]");
        const name = [...asset.querySelectorAll("span")].find((s) => s.title.startsWith("A very long"));
        const units = name.nextElementSibling;
        const box = asset.getBoundingClientRect();
        const u = units.getBoundingClientRect();
        const card = asset.firstElementChild.getBoundingClientRect();
        return {
          cut: name.scrollWidth > name.clientWidth,
          units: units.textContent,
          unitsInside: u.right <= box.right + 0.5 && u.width > 0 && units.scrollWidth <= units.clientWidth + 0.5,
          card: { w: Math.round(card.width), h: Math.round(card.height), row: Math.round(box.height) },
        };
      })()`);
      expect(row).toEqual({ cut: true, units: "× 3", unitsInside: true, card: { w: 137, h: row.card.row, row: row.card.row } });
      expect(row.card.row).toBeGreaterThanOrEqual(139);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("several item rows", () => {
  it.each([360, 390, 1440])("at %i px sit 8px apart", async (width) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open("labels=items");
      const gap = await page.evaluate<number>(`(() => {
        const [first, second] = [...document.querySelectorAll("[data-testid=asset]")].map((e) => e.getBoundingClientRect());
        return Math.round(second.top - first.bottom);
      })()`);
      expect(gap).toBe(8);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("an item row priced in MANA", () => {
  it.each([
    [360, "12123456789123456789", "12.123456789123456789"],
    [390, "12123456789123456789", "12.123456789123456789"],
    [360, "123456789123456789123456789", "123,456,789.123456789123456789"],
    [1440, "123456789123456789123456789", "123,456,789.123456789123456789"],
  ])("at %i px keeps every digit of %s wei inside the row, beside its mark", async (width, wei, figure) => {
    await page.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    try {
      await open(`labels=asset&mana=${wei}`);
      const got = await page.evaluate<{ text: string; inside: boolean; mark: boolean; unit: string }>(`(() => {
        const row = document.querySelector("[data-testid=asset]").getBoundingClientRect();
        const price = document.querySelector("[data-testid=asset-price]");
        const figure = [...price.children].find((c) => c.tagName === "SPAN" && !c.className.includes("unit"));
        const range = document.createRange();
        range.selectNodeContents(figure);
        const rects = [...range.getClientRects()];
        const mark = price.querySelector("svg").getBoundingClientRect();
        return {
          text: figure.textContent,
          inside: rects.length > 0 && rects.every((r) => r.left >= row.left - 0.5 && r.right <= row.right + 0.5 && r.bottom <= row.bottom + 0.5),
          mark: mark.right <= rects[0].left + 0.5 && mark.width > 0,
          unit: price.textContent,
        };
      })()`);
      expect(got).toEqual({ text: figure, inside: true, mark: true, unit: `${figure} MANA` });
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride");
    }
  }, 30_000);
});

describe("the checkout dialog's closing", () => {
  it("closes on Escape and gives the focus back to Buy now", async () => {
    await open();
    await key("Escape");
    await page.until("document.documentElement.dataset.closed === '1'");
    expect(await isOpen()).toBe(false);
    expect(await focused()).toBe("buy-now");
  }, 30_000);

  it("neither closes nor asks to on Escape or the backdrop while a purchase runs, and shows no close button", async () => {
    await open("busy=1");
    await key("Escape");
    await page.press({ x: 4, y: 4 });
    expect(await closes()).toBe(null);
    expect(await isOpen()).toBe(true);
    expect(await page.evaluate<number>("document.querySelectorAll('[data-testid=checkout] button[aria-label=Close]').length")).toBe(0);
  }, 30_000);
});
