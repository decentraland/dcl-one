// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { shopCart, useCart } from "@dcl/one-ui/apps/shop/wallet-account";
import { ShopProviders } from "./host";
import { testIdentity } from "./market-test-harness";

const first = "0x000000000000000000000000000000000000c001";
const second = "0x000000000000000000000000000000000000c002";
const contract = "0x000000000000000000000000000000000000c011";
const originalAsset = { chainId: 137, contract, token: { kind: "item", itemId: "7" } };

function CartState() {
  const snapshot = useCart((state) => state);
  return <output>{JSON.stringify([snapshot.account, snapshot.lines.map((line) => line.display.name), snapshot.checkout?.id])}</output>;
}

/** `null` is nobody signed in. */
function frame(account: string | null) {
  return <ShopProviders host={{ identity: account ? testIdentity(account) : null, walletKind: account ? "managed" : null }}><CartState /></ShopProviders>;
}

afterEach(() => {
  shopCart.scopeTo(null);
  for (const account of [first, second]) {
    localStorage.removeItem("dcl-shop-cart:v1:" + account);
    localStorage.removeItem("dcl-shop-checkout:v1:" + account);
  }
});

it("restores each account's own cart and checkout across an account switch", async () => {
  const checkout = { id: "already-signed", account: first, groups: [], createdAt: 1 };
  localStorage.setItem("dcl-shop-checkout:v1:" + first, JSON.stringify(checkout));
  localStorage.setItem("dcl-shop-cart:v1:" + first, JSON.stringify({ version: 1, lines: [
    { id: "previous-line", asset: originalAsset, display: { name: "Original" }, quantity: 1, listing: {}, seen: null }
  ] }));
  const view = render(frame(first));
  await waitFor(() => expect(JSON.parse(screen.getByRole("status").textContent!)).toEqual([first, ["Original"], "already-signed"]));
  view.rerender(frame(second));
  await waitFor(() => expect(JSON.parse(screen.getByRole("status").textContent!)).toEqual([second, [], null]));
  expect(JSON.parse(localStorage.getItem("dcl-shop-checkout:v1:" + first)!)).toEqual(checkout);

  view.rerender(frame(first));
  await waitFor(() => expect(JSON.parse(screen.getByRole("status").textContent!)).toEqual([first, ["Original"], "already-signed"]));
});

// Signing in again ends the old sign-in first, so the cart goes through nobody signed in.
it.each([
  ["the same account finds its cart as it left it", first, [first, ["Original"], "already-signed"]],
  ["another account finds its own, and nothing of the first one's", second, [second, [], null]],
] as const)("signing in again: %s", async (_who, account, expected) => {
  const cart = JSON.stringify({ version: 1, lines: [{ id: "previous-line", asset: originalAsset, display: { name: "Original" }, quantity: 1, listing: {}, seen: null }] });
  localStorage.setItem("dcl-shop-checkout:v1:" + first, JSON.stringify({ id: "already-signed", account: first, groups: [], createdAt: 1 }));
  localStorage.setItem("dcl-shop-cart:v1:" + first, cart);
  const says = () => JSON.parse(screen.getByRole("status").textContent!);
  const view = render(frame(first));
  await waitFor(() => expect(says()).toEqual([first, ["Original"], "already-signed"]));
  view.rerender(frame(null));
  await waitFor(() => expect(says()).toEqual([null, [], null]));
  view.rerender(frame(account));
  await waitFor(() => expect(says()).toEqual(expected));
  // Whoever signed in, the first account's cart is still there for it.
  expect(JSON.parse(localStorage.getItem("dcl-shop-cart:v1:" + first)!).lines).toHaveLength(1);
});
