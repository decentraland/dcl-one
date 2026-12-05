import type { ShouldRevalidateFunctionArgs } from "react-router";
import { expect, it } from "vitest";

import { noteRootSid, shouldRevalidate } from "./root";

/**
 * A navigation from one path to another, with the answer React Router would give by default. Single fetch gives
 * true on every navigation that is not after an action (react-router dom/ssr/single-fetch.js).
 */
function args(from: string, to: string, defaultShouldRevalidate: boolean, formMethod?: ShouldRevalidateFunctionArgs["formMethod"]): ShouldRevalidateFunctionArgs {
  return { currentUrl: new URL(`https://sites.test${from}`), currentParams: {}, nextUrl: new URL(`https://sites.test${to}`), nextParams: {}, formMethod, defaultShouldRevalidate };
}

it("keeps root's data on navigation to the same pathname", () => {
  expect(shouldRevalidate(args("/create/preview?tab=recent", "/create/preview", true))).toBe(false);
});

it("reloads root's data when a visitor enters the Creator Hub, which alone reads the committee seat", () => {
  expect(shouldRevalidate(args("/profile/me", "/create/preview", false))).toBe(true);
  expect(shouldRevalidate(args("/profile/me", "/Create/preview", false))).toBe(true);
  expect(shouldRevalidate(args("/create/preview", "/create/collections", false))).toBe(false);
  expect(shouldRevalidate(args("/create/preview", "/blog", false))).toBe(false);
});

it("keeps root's data between Shop pages and reloads it when the visitor leaves the Shop", () => {
  expect(shouldRevalidate(args("/shop/overview", "/shop/item/0x0768847951fddd4e73e670800da26d953a77059b/0", true))).toBe(false);
  expect(shouldRevalidate(args("/shop/item/0x0768847951fddd4e73e670800da26d953a77059b/0", "/shop/cart", true))).toBe(false);
  expect(shouldRevalidate(args("/shop", "/shop/overview", true))).toBe(false);
  expect(shouldRevalidate(args("/shop/cart", "/shop/overview", true, "POST"))).toBe(true);
  expect(shouldRevalidate(args("/shop/cart", "/places", true))).toBe(true);
  expect(shouldRevalidate(args("/places", "/shop/overview", true))).toBe(true);
  expect(shouldRevalidate(args("/shop/overview", "/shopping", true))).toBe(true);
  expect(shouldRevalidate(args("/shop/cart", "/create/scenes", true))).toBe(true);
});

it("reloads root's data that names no visitor (the cart's shared document) on the next move, also to a Shop page", () => {
  noteRootSid(null);
  try {
    expect(shouldRevalidate(args("/shop/cart", "/shop/overview", true))).toBe(true);
    expect(shouldRevalidate(args("/shop/cart", "/places", false))).toBe(true);
    expect(shouldRevalidate(args("/shop/cart", "/shop/cart", true))).toBe(false);
  } finally {
    noteRootSid("visitor-sid");
  }
  expect(shouldRevalidate(args("/shop/cart", "/shop/overview", true))).toBe(false);
});
