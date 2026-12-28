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

function frame(account: string) {
  return <ShopProviders host={{ identity: testIdentity(account), walletKind: "managed" }}><CartState /></ShopProviders>;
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
