// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { CartStorage } from "@shop/cart/storage";
import type { GroupProgress } from "@shop/model/purchase";
import { BOOK, storeMint } from "@shop/payment/fixtures";
import CartPage from "./CartPage";
import { createDemo, DemoShell } from "./demo";
import { unanswered } from "./unanswered";

const COLLECTION_STORE = "0x214ffc0f0103735728dc66b61a22e4f163e275ae";
const UNCONFIRMED = /network hasn't confirmed this payment yet\. Check again to look for it and, if it isn't there, send the same payment once more/;

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** The buyer's cart: a mint to pay in MANA through the relay, whose transaction isn't mined. */
function openCart(storage: CartStorage) {
  const demo = createDemo({ session: "web3", storage, relay: "ok", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", method: "mana" }] });
  demo.cart.setQuantity(demo.lines[0]!.id, 1);
  demo.chain.allowances.set(`137:${BOOK.buyer}:${COLLECTION_STORE}`, 10n ** 24n);
  demo.chain.manaBalances.set(`137:${BOOK.buyer}`, 10n ** 24n);
  demo.relay.state.confirm = "none";
  render(
    <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
      <CartPage />
    </DemoShell>,
  );
  return demo;
}

async function press(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}

const checkAgain = () => screen.getByRole("button", { name: "Check again" });
const sentCalls = (demo: ReturnType<typeof createDemo>) => demo.relay.posts.map((p) => (p as { transactionData: { params: [string, string] } }).transactionData.params[1]);

describe("a cart whose MANA payment has a transaction with no receipt", () => {
  afterEach(() => sessionStorage.clear());

  it("says that checking again may send the same payment, which then completes the purchase with nothing signed again", async () => {
    const demo = openCart(memoryStorage());
    await press(() => screen.getByTestId("pay-with-mana"));
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    expect(screen.getAllByText(UNCONFIRMED).length).toBeGreaterThan(0);
    demo.relay.state.confirm = "success";
    await press(checkAgain);
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(sentCalls(demo)).toHaveLength(2);
    expect(new Set(sentCalls(demo)).size).toBe(1);
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toHaveLength(1);
  });

  it("sends nothing by itself when the cart is opened again", async () => {
    const storage = memoryStorage();
    openCart(storage);
    await press(() => screen.getByTestId("pay-with-mana"));
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    cleanup();
    const demo = openCart(storage);
    let reads = 0;
    const { finalized } = demo.evidence;
    demo.evidence.finalized = (chainId) => (reads++, finalized(chainId));
    expect((await screen.findAllByText(UNCONFIRMED)).length).toBeGreaterThan(0);
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {});
    expect(demo.relay.posts).toEqual([]);
  });
});

describe("what a payment with a transaction says of checking again", () => {
  const group = (over: Partial<GroupProgress>) => ({ status: "pending", txHash: "0xd4", key: { method: "mana", chainId: 137 }, payment: { data: "0xda" }, ...over }) as GroupProgress;

  it.each<[string, GroupProgress, boolean, ReturnType<typeof unanswered>]>([
    ["kept, may be sent again", group({}), true, "unconfirmed"],
    ["kept, in a browser with no locks, is only followed", group({}), false, null],
    ["not kept, is only followed", group({ payment: undefined }), true, null],
    ["in Credits, is only followed", group({ key: { method: "credits", chainId: 137 } as GroupProgress["key"], payment: undefined }), true, null],
    ["confirmed, says nothing", group({ status: "confirmed" }), true, null],
  ])("%s", (_case, progress, canSendAgain, text) => {
    expect(unanswered(progress, canSendAgain)).toBe(text);
  });
});
