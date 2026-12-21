// @vitest-environment node
// The in-world Shop's header keeps its cart whole and in reach, whatever it has to hold: over the lobby the modal's Close
// is drawn over the header's end, so a header that overflows puts the cart under it. The search gives way first, then
// Filters, then Sort. jsdom has no layout, so this drives Chrome or Chromium.
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../../../../sites/src/features/test-utils/browser/harness";
import type { HeaderCase } from "./inWorldShopHeader";

// Served from this package, with its Vitest aliases (@hud-host is this host).
const page = browserPage("/test/browser/inWorldShopHeader.tsx", {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  config: fileURLToPath(new URL("../../vitest.config.ts", import.meta.url)),
  aliases: true,
  dedupe: ["viem", "@tanstack/react-query"],
  prebundle: ["react/jsx-runtime", "viem", "@tanstack/react-query"],
});
const { evaluate, until } = page;
beforeAll(async () => {
  await page.open();
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await until("window.showHeader");
}, 120_000);
afterAll(page.close);

const mana = (whole: number, cents: number): string => String(BigInt(whole * 100 + cents) * 10n ** 16n);
const APP = "document.querySelector('iframe').contentDocument";
const button = (name: string) => `[...${APP}.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).startsWith(${JSON.stringify(name)}))`;

/** Wearables' header, the section with the most in it, holding `shown`. */
async function header(shown: HeaderCase) {
  await evaluate(`window.showHeader(${JSON.stringify(shown)})`);
  await until(`${APP}?.querySelector('[aria-label^="MANA balance"]') && ${APP}.querySelector('[aria-label^="Credits balance"]') && ${APP}.fonts.status === 'loaded'`);
  await evaluate(`[...${APP}.querySelectorAll('[role=tab]')].find((t) => t.textContent === 'Wearables').click()`);
  await until(`${button("Sort by")} && ${APP}.querySelector('[role=switch]')`);
  return evaluate<{ tabs: string[]; cartReached: boolean; cartRight: number; end: number; filters: string; sort: string }>(`(() => {
    const cart = ${button("Cart")}, r = cart.getBoundingClientRect();
    // the cart's own edges, not only its middle: a Close drawn over a part of it takes that part's presses
    const at = [r.left + 2, (r.left + r.right) / 2, r.right - 2].map((x) => ${APP}.elementFromPoint(x, (r.top + r.bottom) / 2));
    const close = ${shown.modal} ? ${button("Close")} : null;
    return {
      tabs: [...${APP}.querySelectorAll('header [role=tab]')].map((t) => t.textContent),
      cartReached: at.every((el) => cart.contains(el)),
      cartRight: r.right,
      end: close ? close.getBoundingClientRect().left : cart.closest('header').getBoundingClientRect().right,
      filters: ${button("Filters")}.innerText.trim(),
      sort: ${button("Sort by")}.innerText.trim()
    };
  })()`);
}

describe("the in-world Shop's header", () => {
  it.each([
    ["a managed account, small balances", { wallet: "managed", credits: 19, mana: mana(71, 21) }, "FILTERS", "SORT BY"],
    ["a managed account, long balances", { wallet: "managed", credits: 12_345, mana: mana(1_234, 56) }, "", "SORT BY"],
    ["a web3 wallet, with Lands, small balances", { wallet: "web3", credits: 19, mana: mana(71, 21) }, "", "SORT BY"],
    ["a web3 wallet, with Lands, long balances", { wallet: "web3", credits: 12_345, mana: mana(12_345, 67) }, "", "SORT"],
    ["a web3 wallet, with Lands, six digits of MANA", { wallet: "web3", credits: 12_345, mana: mana(123_456, 67) }, "", "SORT"],
    ["a web3 wallet, with Lands, seven digits of MANA", { wallet: "web3", credits: 12_345, mana: mana(1_234_567, 67) }, "", "SORT"],
    // The widest the two pills draw: every digit a wide one, at the most digits each keeps.
    ["a web3 wallet, with Lands, the widest balances", { wallet: "web3", credits: 888_888, mana: mana(8_888, 88) }, "", "SORT"],
    ["a web3 wallet, with Lands, the widest short balances", { wallet: "web3", credits: 888_888_888, mana: mana(888_888_888, 88) }, "", "SORT"],
  ] as const)("over the lobby, leaves the cart clear of the modal's Close: %s", async (_case, shown, filters, sort) => {
    const seen = await header({ modal: true, ...shown });
    expect(seen.tabs.includes("Lands")).toBe(shown.wallet === "web3");
    expect(seen.cartReached).toBe(true);
    expect(seen.end - seen.cartRight, "the gap").toBeGreaterThan(0);
    expect([seen.filters, seen.sort]).toEqual([filters, sort]);
  });

  it("full screen, keeps the cart on the screen with the longest balances, and Filters' label while there is room", async () => {
    const full = await header({ modal: false, wallet: "web3", credits: 12_345, mana: mana(12_345, 67) });
    expect(full.cartReached).toBe(true);
    expect(full.end - full.cartRight).toBeGreaterThanOrEqual(20);
    const roomy = await header({ modal: false, wallet: "web3", credits: 19, mana: mana(71, 21) });
    expect([roomy.filters, roomy.sort]).toEqual(["FILTERS", "SORT BY"]);
    expect(roomy.cartReached).toBe(true);
  });
});
