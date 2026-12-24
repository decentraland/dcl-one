// @vitest-environment node
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserPage } from "../../test-utils/browser/harness";

const page = browserPage("/src/features/components/chrome/topBar.browser.tsx", { aliases: true });
beforeAll(page.open, 120_000);
afterAll(page.close);
afterEach(async () => {
  await page.send("Emulation.clearDeviceMetricsOverride");
  expect(page.runtimeErrors).toEqual([]);
});

const MENU = "header nav button[aria-haspopup=dialog]";
const BALANCES = ["credits", "ethereum", "polygon"];

type Box = { left: number; right: number; top: number; bottom: number } | null;
const PANEL = "[data-testid=navbar-panel]";

async function at(width: number) {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: false });
  await page.load();
  await page.send("Page.bringToFront");
  await page.until("document.querySelector('[data-testid=balances]')");
  await page.evaluate("document.fonts.ready.then(() => true)");
}

/** The visible box of each element `selector` matches, or null when it draws nothing. */
function boxes(selector: string) {
  return page.evaluate<Box[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return el.getClientRects().length && r.width > 0 && r.height > 0 && style.visibility === "visible" && el.checkVisibility({ opacityProperty: true })
      ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      : null;
  })`);
}

const LOGO = "header nav a > img";

const scrollWidth = () => page.evaluate<number>("document.documentElement.scrollWidth");

function balanceLinks() {
  return page.evaluate(`[...document.querySelectorAll("header nav a[data-balance]")].map((link) => {
    const box = link.getBoundingClientRect();
    const icon = link.querySelector("img, svg");
    const points = [box.left + 1, box.right - 1];
    return {
      label: link.textContent,
      iconVisible: icon.getBoundingClientRect().width > 0 && icon.checkVisibility({ visibilityProperty: true }),
      decorative: icon.getAttribute("aria-hidden"),
      clickable: points.every((x) => link.contains(document.elementFromPoint(x, box.top + box.height / 2))),
    };
  })`);
}

it("shows all three balances at 390px when they fit and hides them again when the amounts grow", async () => {
  await at(390);
  const toggle = await page.center("#toggle-balances");
  await page.press(toggle);
  await page.until("document.querySelector('[data-balance=credits]').textContent === '30'");
  expect(await balanceLinks()).toEqual([
    { label: "30", iconVisible: true, decorative: "true", clickable: true },
    { label: "101.1", iconVisible: true, decorative: "true", clickable: true },
    { label: "101.1", iconVisible: true, decorative: "true", clickable: true },
  ]);
  expect(await scrollWidth()).toBe(390);
  await page.press(toggle);
  await page.until("document.querySelector('[data-balance=credits]').textContent === '1,250.5'");
  expect(await boxes("header nav a[data-balance]")).toEqual([null, null, null]);
}, 30_000);

describe.each([320, 360, 390, 430])("the signed-in Sites top bar at %ipx", (width) => {
  it("does not scroll sideways and draws the whole menu button inside the viewport", async () => {
    await at(width);
    expect(await scrollWidth()).toBe(width);
    const [menu] = await boxes(MENU);
    expect(menu).not.toBeNull();
    expect(menu!.left).toBeGreaterThanOrEqual(0);
    expect(menu!.right).toBeLessThanOrEqual(width);
    expect(menu!.top).toBeGreaterThanOrEqual(0);
    expect(menu!.bottom).toBeLessThanOrEqual(844);
  }, 30_000);

  it("keeps long balances out of the bar and lists all three inside the drawer when the menu opens", async () => {
    await at(width);
    expect((await boxes("header nav [data-balance]")).every((box) => box === null)).toBe(true);
    await page.press(await page.center(MENU));
    await page.until(`document.querySelector("${PANEL} [data-testid=balances]")`);
    await page.evaluate("Promise.all(document.getAnimations().map((a) => a.finished))");
    const shown = await Promise.all(BALANCES.map((balance) => boxes(`${PANEL} [data-balance=${balance}]`)));
    for (const [box] of shown) {
      expect(box).not.toBeNull();
      expect(box!.left).toBeGreaterThanOrEqual(0);
      expect(box!.right).toBeLessThanOrEqual(width);
    }
    const [firstGroup] = await boxes(`${PANEL} ul > li:first-child`);
    expect(firstGroup).not.toBeNull();
    expect(Math.max(...shown.map(([box]) => box!.bottom))).toBeLessThanOrEqual(firstGroup!.top);
    // The drawer scrolls on its own: an overflow inside it would not show in the document's width.
    const drawer = await page.evaluate<{ scrollWidth: number; clientWidth: number }>(`(() => {
      const el = document.querySelector("${PANEL}");
      return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
    })()`);
    expect(drawer.scrollWidth).toBe(drawer.clientWidth);
    expect(await scrollWidth()).toBe(width);
  }, 30_000);
});

it("keeps long balances clear of the bell beside French tabs at 1024px", async () => {
  await at(1024);
  await page.press(await page.center("#translate"));
  await page.until("document.querySelector('header nav').textContent.includes('Découvrir')");
  const [bell] = await boxes("header nav button[aria-label^=Notifications]");
  expect(bell).not.toBeNull();
  const links = await boxes("header nav a[data-balance]");
  expect(links).toHaveLength(3);
  for (const box of links) {
    expect(box).not.toBeNull();
    expect(box!.right).toBeLessThanOrEqual(bell!.left);
    expect(box!.top).toBeGreaterThanOrEqual(0);
    expect(box!.bottom).toBeLessThanOrEqual(92);
  }
}, 30_000);

describe.each([768, 1024, 1440])("the signed-in Sites top bar at %ipx", (width) => {
  it("shows all three balances in the bar on one line without scrolling sideways", async () => {
    await at(width);
    const shown = await Promise.all(BALANCES.map((balance) => boxes(`header nav [data-balance=${balance}]`)));
    expect(shown.map(([box]) => box !== null)).toEqual([true, true, true]);
    expect(await balanceLinks()).toMatchObject(BALANCES.map(() => ({ iconVisible: true, clickable: true })));
    const tops = await page.evaluate<number[]>(
      `[...document.querySelectorAll("header nav [data-balance]")].map((el) => Math.round(el.getBoundingClientRect().top))`,
    );
    expect(new Set(tops).size).toBe(1);
    expect(await scrollWidth()).toBe(width);
  }, 30_000);
});

it.each([390, 991, 992, 1023, 1024])("keeps content in place across sign-out and sign-in at %ipx", async (width) => {
  await at(width);
  const [logo] = await boxes(LOGO);
  expect(logo).not.toBeNull();
  const expected = width < 992 ? 64 : 92;
  for (const [step, signedIn] of [true, false, true].entries()) {
    await page.until(`Boolean(document.querySelector('[data-testid=balances]')) === ${signedIn}`);
    expect(await page.evaluate("document.querySelector('header nav').offsetHeight")).toBe(expected);
    expect(await page.evaluate("document.querySelector('#toggle-balances').getBoundingClientRect().top")).toBeCloseTo(expected, 1);
    expect((await boxes(LOGO))[0]).toEqual(logo);
    if (step < 2) await page.press(await page.center("#auth"));
  }
}, 30_000);

it.each([
  [1535, "54px"],
  [1536, "64px"],
  [1920, "64px"],
] as const)(
  "sets both navigation margins at %i px",
  async (width, padding) => {
    await at(width);
    expect(await page.evaluate(`(() => {
      const nav = getComputedStyle(document.querySelector("header nav"));
      return [nav.paddingLeft, nav.paddingRight];
    })()`)).toEqual([padding, padding]);
  },
);

it.each(["Sites", "Shop"])("makes Learn medium on hover without moving the French menu buttons in %s", async (host) => {
  await at(1920);
  await page.press(await page.center("#auth"));
  await page.press(await page.center("#translate"));
  // ShopChrome renders the same top bar outside SitesLayout.
  if (host === "Shop") await page.evaluate('document.querySelector("[data-site-layout]").className = "ui2"');
  const learn = 'header nav a[href="/blog"]';
  await page.until(`document.querySelector('${learn}')?.textContent === "Apprendre"`);
  const menus = "header nav button[aria-expanded]:not([aria-haspopup=dialog])";
  const before = (await boxes(menus)).filter(Boolean);
  expect(before).toHaveLength(3);
  const weight = () => page.evaluate(`getComputedStyle(document.querySelector('${learn}')).fontWeight`);
  expect(await weight()).toBe("400");
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...(await page.center(learn)) });
  await page.until(`document.querySelector('${learn}').matches(':hover')`);
  expect(await weight()).toBe("500");
  expect((await boxes(menus)).filter(Boolean)).toEqual(before);
});
