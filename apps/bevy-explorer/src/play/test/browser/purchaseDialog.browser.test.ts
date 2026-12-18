// @vitest-environment node
// The purchase dialog in the web shell's dialog, laid out in a real browser: Buy Item's payment options at the design's
// sizes, a long name kept to its row, and the message steps (two buttons share their row equally, an illustration sits
// where the design places it). jsdom has no layout, so this drives Chrome or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";

const page = browserPage("/test/browser/purchaseDialog.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem"],
  prebundle: ["react/jsx-runtime", "viem"],
});
const { evaluate, until } = page;
beforeAll(async () => {
  await page.open();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await until("window.showMethod");
}, 120_000);
afterAll(page.close);

/** The dialog's card: inside the shared Modal the Shop's card is a named group. */
const CARD = "document.querySelector('[data-shell-dialog-layers] [role=group]')";

// The design's Choose your payment method: the 600px card, Your Balance's amounts 8px apart, the options 8px apart, each
// 70px (MANA's 71, its price over the rate), the picked one 4px taller, its 2px ring outside the content. The gaps are
// measured between boxes, so no font's metrics move them; the heights follow the line heights of the text inside.
describe("the purchase dialog with its payment options", () => {
  it("is laid out as the design", async () => {
    await evaluate("window.showMethod()");
    await until(`${CARD}?.querySelector('[aria-label="Payment method"]') != null`);
    const at = await evaluate<{ width: number; options: number[]; between: number; balance: number }>(`(() => {
      const dialog = ${CARD};
      const options = [...dialog.querySelectorAll('[aria-label="Payment method"] label')].map((l) => l.getBoundingClientRect());
      const header = dialog.querySelector('h2').parentElement;
      const amounts = [...header.querySelectorAll('[title]')].map((el) => el.parentElement.getBoundingClientRect());
      return {
        width: dialog.getBoundingClientRect().width,
        options: options.map((r) => r.height),
        between: options[1].top - options[0].bottom,
        balance: amounts[1].left - amounts[0].right,
      };
    })()`);
    expect(at.width).toBe(600);
    // Credits picked, 70 + its ring; MANA 71, its price over the rate (picked, the design's 75).
    expect(at.options).toEqual([74, 71]);
    expect(at.between).toBe(8);
    expect(at.balance).toBe(8);
  });

  it("keeps a long name to one line of its row, cut off, and the dialog's height", async () => {
    const LONG = "Golden Christmas Hat of the Winter Festival Limited Edition";
    const measure = (name: string) =>
      evaluate<{ cut: boolean; lines: number; height: number }>(`(() => {
        const dialog = ${CARD};
        const el = [...dialog.querySelectorAll('[title]')].find((t) => t.title === ${JSON.stringify(name)});
        return { cut: el.scrollWidth > el.clientWidth + 1, lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)), height: dialog.getBoundingClientRect().height };
      })()`);
    const short = await measure("Santa's Hat");
    expect(short.cut).toBe(false);
    await evaluate(`window.showMethod(${JSON.stringify(LONG)})`);
    await until(`[...${CARD}.querySelectorAll('[title]')].some((t) => t.title === ${JSON.stringify(LONG)})`);
    const long = await measure(LONG);
    expect(long.cut).toBe(true);
    expect(long.lines).toBe(1);
    expect(long.height).toBe(short.height);
  });
});

describe("the purchase dialog's message steps", () => {
  /** Shows a step and waits for its title. */
  const step = async (view: object, title: string) => {
    await evaluate(`window.showStep(${JSON.stringify(view)})`);
    await until(`document.querySelector('[data-shell-dialog-layers] [role=group] h2')?.textContent === ${JSON.stringify(title)}`);
  };

  it("gives Confirm in your wallet's CANCEL and its loading button equal halves of the row, as any two buttons", async () => {
    await step({ step: "wallet", close: "Cancel" }, "Confirm in your wallet");
    const at = await evaluate<{ cancel: number; waiting: number; row: number }>(`(() => {
      const actions = document.querySelector('[data-shell-dialog-layers] [role=group] [data-dialog-actions]');
      const w = (el) => el.getBoundingClientRect().width;
      return {
        cancel: w([...actions.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')),
        waiting: w(actions.querySelector('[role=status]')),
        row: w(actions),
      };
    })()`);
    expect(at.row).toBe(472);
    expect(at.cancel).toBe(224);
    expect(at.waiting).toBe(224);
  });

  it("draws Purchase in progress's, Sign in to buy's and the Error modal's illustrations in the 60px slot above the title, where the design places them", async () => {
    const illustration = () =>
      evaluate<{ loaded: boolean; slot: [number, number]; at: [number, number, number, number] }>(`(() => {
        const img = document.querySelector('[data-shell-dialog-layers] [role=group] [aria-hidden=true] > img');
        const s = img.parentElement.getBoundingClientRect();
        const r = img.getBoundingClientRect();
        return { loaded: img.complete && img.naturalWidth > 0, slot: [s.width, s.height], at: [r.x - s.x, r.y - s.y, r.width, r.height] };
      })()`);
    for (const [view, title, at] of [
      [{ step: "pending" }, "Purchase in progress", [0, 0, 60, 60]],
      [{ step: "signIn" }, "Sign in to buy", [1, 0, 59, 61]],
      [{ step: "failed", message: "You declined the signature.", retry: true }, "Oops! Something went wrong", [0, 0, 60, 60]],
    ] as const) {
      await step(view, title);
      await until("document.querySelector('[data-shell-dialog-layers] [role=group] [aria-hidden=true] > img')?.complete");
      const drawn = await illustration();
      expect(drawn.loaded).toBe(true);
      expect(drawn.slot).toEqual([60, 60]);
      expect(drawn.at).toEqual(at);
    }
  });
});
