// @vitest-environment node
import { afterAll, beforeAll, expect, it } from "vitest";
import { browserPage } from "../../../test-utils/browser/harness";

// The 3D preview's loading text sits over the preview's own background (the Shop's blue), where text/secondary read at
// 1.6:1: it is text/primary with a soft shadow.
const page = browserPage("/src/features/shop/detail/components/previewPending.browser.tsx", {
  aliases: true,
  dedupe: ["viem", "zod"],
  prebundle: ["react/jsx-runtime", "viem", "zod"],
});
beforeAll(page.open, 120_000);
afterAll(page.close);

it("should draw the loading text in text/primary with a soft shadow, readable over the preview's blue", async () => {
  await page.load("#iframe");
  await page.until(`!!document.querySelector('[data-testid="preview-pending"]')`);
  const text = await page.evaluate<{ label: string; color: string; shadow: string }>(`(() => {
    const pending = document.querySelector('[data-testid="preview-pending"]');
    const style = getComputedStyle(pending);
    return { label: pending.textContent.trim(), color: style.color, shadow: style.textShadow };
  })()`);
  expect(text).toEqual({ label: "Loading 3D preview…", color: "rgb(252, 252, 252)", shadow: "rgba(0, 0, 0, 0.4) 0px 1px 2px" });
}, 30_000);

it.each(["no-preference", "reduce"])("reveals Bevy over the cover and immediately conceals the old scene with motion set to %s", async (motion) => {
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: motion }] });
  await page.load("#iframe");
  await page.until('!!document.querySelector(".shop-preview iframe")');
  const states = await page.evaluate<string[][]>(`(async () => {
    const frame = document.querySelector(".shop-preview iframe");
    const cover = document.querySelector(".shop-preview img");
    const read = () => [getComputedStyle(frame).opacity, getComputedStyle(cover).opacity, getComputedStyle(cover).visibility, getComputedStyle(cover).pointerEvents];
    const toggle = async () => {
      document.querySelector("button").click();
      await Promise.resolve();
    };
    const loading = read();
    await toggle();
    for (const animation of [...frame.getAnimations(), ...cover.getAnimations()]) {
      animation.pause();
      animation.currentTime = 90;
    }
    const halfway = [...read(), getComputedStyle(cover).filter];
    await toggle();
    return [loading, halfway, read()];
  })()`);
  const covered = ["0", "1", "visible", "none"];
  expect(states[0]).toEqual(covered);
  if (motion === "reduce") {
    expect(states[1]).toEqual(["1", "0", "hidden", "none", "none"]);
  } else {
    const [frame, cover, visibility, pointer, filter] = states[1];
    expect(filter).toMatch(/^blur\([1-9][0-9.]*px\)$/);
    expect(Number(frame)).toBeCloseTo(0.5);
    expect(Number(cover)).toBeGreaterThan(0);
    expect(Number(cover)).toBeLessThan(Number(frame));
    expect([visibility, pointer]).toEqual(["visible", "none"]);
  }
  expect(states[2]).toEqual(covered);
}, 30_000);

it("delays the visible status for 1.5 seconds when entering and re-entering the loading state", async () => {
  await page.load("#iframe");
  await page.until('!!document.querySelector(".shop-preview iframe")');
  const samples = await page.evaluate<string[][]>(`(async () => {
    const initial = getComputedStyle(document.querySelector(".shop-preview [role=status]")).animationDelay;
    const restart = async () => {
      document.querySelector("button").click();
      await Promise.resolve();
      document.querySelector("button").click();
      await Promise.resolve();
      const status = document.querySelector(".shop-preview [role=status]");
      const animation = status.getAnimations()[0];
      animation.pause();
      return [1000, 1499, 1650].map(t => {
        animation.currentTime = t;
        return getComputedStyle(status).opacity;
      });
    };
    return [[initial], await restart(), await restart()];
  })()`);
  expect(samples).toEqual([["1.5s"], ["0", "0", "1"], ["0", "0", "1"]]);
}, 30_000);

it("switches the canvas immediately and keeps its shorter loader delay", async () => {
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  await page.load("#canvas");
  await page.until('!!document.querySelector(".shop-preview canvas")');
  const states = await page.evaluate<string[][]>(`(async () => {
    const canvas = document.querySelector(".shop-preview canvas");
    const read = () => {
      const status = document.querySelector(".shop-preview [role=status]");
      return [getComputedStyle(canvas).opacity, getComputedStyle(canvas).transitionDuration, status ? getComputedStyle(status).animationDelay : ""];
    };
    const toggle = async () => {
      document.querySelector("button").click();
      await Promise.resolve();
      return read();
    };
    return [read(), await toggle(), await toggle()];
  })()`);
  const loading = ["0", "0s", "0.8s"];
  expect(states).toEqual([loading, ["1", "0s", ""], loading]);
}, 30_000);
