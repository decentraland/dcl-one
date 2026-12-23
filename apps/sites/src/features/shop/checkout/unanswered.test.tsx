// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CartStorage } from "@shop/cart/storage";
import { BOOK, storeMint } from "@shop/payment/fixtures";
import BuyModal, { resetBuyNowCarts } from "../detail/components/BuyModal";
import CartPage from "./CartPage";
import { createDemo, DemoShell, type DemoScenario } from "./demo";

const COLLECTION_STORE = "0x214ffc0f0103735728dc66b61a22e4f163e275ae";
const RESEND = /didn't get an answer about this payment\. Check again to send the same payment once more/;
const WAIT = /Too many fee-free requests/;
const UNKNOWN = /can't tell whether this payment went through, and it can't be sent again from here/;

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** The buyer's cart in one tab of a browser that keeps `storage`: a mint to pay in MANA from their own wallet. */
function openCart(storage: CartStorage, relay: DemoScenario["relay"], tweak: (demo: ReturnType<typeof createDemo>) => void = () => {}) {
  const demo = createDemo({ session: "web3", storage, relay, lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", method: "mana" }] });
  demo.cart.setQuantity(demo.lines[0]!.id, 1);
  demo.chain.allowances.set(`137:${BOOK.buyer}:${COLLECTION_STORE}`, 10n ** 24n);
  demo.chain.manaBalances.set(`137:${BOOK.buyer}`, 10n ** 24n);
  tweak(demo);
  const view = render(
    <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
      <CartPage />
    </DemoShell>,
  );
  return { demo, view };
}

const sentCalls = (demo: ReturnType<typeof createDemo>) => demo.relay.posts.map((p) => (p as { transactionData: { params: [string, string] } }).transactionData.params[1]);
const group = (demo: ReturnType<typeof createDemo>) => demo.cart.getSnapshot().checkout!.groups[0]!;

async function press(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}

async function payAndLoseTheAnswer(storage = memoryStorage()) {
  const { demo, view } = openCart(storage, "down");
  await press(() => screen.getByTestId("pay-with-mana"));
  await screen.findByText("A purchase from this cart is still being confirmed");
  return { demo, view, storage };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetBuyNowCarts();
  sessionStorage.clear();
});

describe("a cart whose MANA payment got no answer", () => {
  it("says so, and that checking again sends the same payment", async () => {
    await payAndLoseTheAnswer();
    expect(screen.getByTestId("checkout-group")).toHaveTextContent(RESEND);
    expect(screen.getAllByText(RESEND)).toHaveLength(2);
  });

  it("after a reload, Check again sends the payment signed before and completes the purchase", async () => {
    const { demo: before, storage } = await payAndLoseTheAnswer();
    cleanup();
    const { demo } = openCart(storage, "ok");
    expect(screen.getByTestId("checkout-group")).toHaveTextContent(RESEND);
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(sentCalls(demo)).toEqual(sentCalls(before));
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toEqual([]);
    expect(demo.cart.getSnapshot().lines).toEqual([]);
  });

  it("cleared of its items, still shows the payment and checks it again", async () => {
    const { demo } = await payAndLoseTheAnswer();
    await press(() => screen.getByRole("button", { name: "Clear cart" }));
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]));
    demo.relay.state.mode = "ok";
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(new Set(sentCalls(demo)).size).toBe(1);
  });

  it("in a browser without Web Locks, promises only to look, and sends nothing again", async () => {
    const { storage } = await payAndLoseTheAnswer();
    cleanup();
    const { demo } = openCart(storage, "ok", (d) => void (d.services.locks = null));
    expect(screen.getByTestId("checkout-group")).toHaveTextContent(/Check again to see if it went through\./);
    expect(screen.queryByText(RESEND)).toBeNull();
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled());
    expect(demo.relay.posts).toEqual([]);
  });

  it.each([
    ["takes the payment", "ok"],
    ["doesn't answer", "down"],
  ] as const)("asked for again after a rate limit, stops saying to wait when the relay %s", async (_answer, mode) => {
    const { demo } = openCart(memoryStorage(), "refuse", (d) => {
      Object.assign(d.relay.state, { refuseStatus: 429, refuseEvidence: false, refuseBody: { code: "rate_limited" }, confirm: "none" });
      // The page keeps a relay's wait by its address: the other tests' relay has none.
      d.services.relayerUrl = `https://throttled-${mode}.test/transactions-api/v1`;
    });
    await press(() => screen.getByTestId("pay-with-mana"));
    const row = await screen.findByTestId("checkout-group");
    await waitFor(() => expect(row).toHaveTextContent(WAIT));
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 5 * 60_000);
    demo.relay.state.mode = mode;
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(2));
    await waitFor(() => expect(row).not.toHaveTextContent(WAIT));
    await waitFor(() => expect(!!group(demo).txHash).toBe(mode === "ok"));
  });

  it("sends nothing by itself when the cart is opened again", async () => {
    const { storage } = await payAndLoseTheAnswer();
    cleanup();
    const { demo } = openCart(storage, "ok");
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled());
    await act(async () => {});
    expect(demo.relay.posts).toEqual([]);
    expect(group(demo).status).toBe("submitted");
  });

  it("stored before payments were kept, says it can't tell and never sends it", async () => {
    const { demo: before, storage } = await payAndLoseTheAnswer();
    before.cart.replaceCheckout({ ...before.cart.getSnapshot().checkout!, groups: [{ ...group(before), payment: undefined }] });
    cleanup();
    const { demo } = openCart(storage, "ok");
    expect(screen.getByTestId("checkout-group")).toHaveTextContent(UNKNOWN);
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled());
    expect(demo.relay.posts).toEqual([]);
    expect(group(demo).status).toBe("submitted");
  });

  it("open in another tab since before the payment, starts none of its own there", async () => {
    const storage = memoryStorage();
    const { demo: other, view } = openCart(storage, "ok");
    await waitFor(() => expect(within(view.container).getByTestId("pay-with-mana")).toBeEnabled());
    const { view: paying } = openCart(storage, "down");
    await press(() => within(paying.container).getByTestId("pay-with-mana"));
    await within(paying.container).findByText("A purchase from this cart is still being confirmed");
    await press(() => within(view.container).getByTestId("pay-with-mana"));
    expect(await within(view.container).findByText("A purchase from this cart is still being confirmed")).toBeInTheDocument();
    expect(other.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toEqual([]);
    expect(other.relay.posts).toEqual([]);
  });
});

describe("a cart whose MANA payment was declined, open in two tabs", () => {
  const FAILED = /Oops! Something went wrong/;
  const UNFINISHED = "A purchase from this cart didn't finish";
  const CONFIRMING = "A purchase from this cart is still being confirmed";
  const signatures = (demo: ReturnType<typeof createDemo>) => demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").length;

  async function declinedInBoth(relay: DemoScenario["relay"]) {
    const storage = memoryStorage();
    const first = openCart(storage, "ok", (d) => void (d.wallet.next = "reject"));
    await press(() => within(first.view.container).getByTestId("pay-with-mana"));
    await within(first.view.container).findByText(UNFINISHED);
    const second = openCart(storage, relay);
    await within(second.view.container).findByText(UNFINISHED);
    return { first, second };
  }
  const resume = ({ view }: ReturnType<typeof openCart>) => press(() => within(view.container).getByRole("button", { name: "Resume" }));

  /** Resumes in the first tab, which waits for its item's price until the answered call. */
  async function resumeUntilPriced(first: ReturnType<typeof openCart>) {
    const resolvers = first.demo.services.resolvers!;
    const { store } = resolvers;
    let priced = () => {};
    const waiting = new Promise<void>((resolve) => (priced = resolve));
    const asked = vi.fn();
    resolvers.store = async (...args) => {
      asked();
      await waiting;
      return store(...args);
    };
    await resume(first);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    return () => act(async () => priced());
  }

  it("resumed in both, is paid for in one, and the other shows that payment", async () => {
    const { first, second } = await declinedInBoth("down");
    first.demo.relay.state.mode = "down";
    const price = await resumeUntilPriced(first);
    await resume(second);
    await within(second.view.container).findByText(CONFIRMING);
    await price();
    await within(first.view.container).findByText(CONFIRMING);
    expect(group(first.demo)).toMatchObject({ status: "submitted", payment: { data: sentCalls(second.demo)[0] } });
    expect(new Set([...sentCalls(first.demo), ...sentCalls(second.demo)]).size).toBe(1);
    expect(signatures(first.demo)).toBe(1);
  });

  it("paid for in one, shows the other that payment when it pays too, not its own last failure", async () => {
    const { first, second } = await declinedInBoth("down");
    const view = within(first.view.container);
    await resume(second);
    await within(second.view.container).findByText(CONFIRMING);
    fireEvent.click(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull());
    await press(() => view.getByTestId("pay-with-mana"));
    await view.findByText(CONFIRMING);
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("resumed in both and bought in one, leaves nothing to buy in the other", async () => {
    const { first, second } = await declinedInBoth("ok");
    const price = await resumeUntilPriced(first);
    await resume(second);
    await within(second.view.container).findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    await price();
    await waitFor(() => expect(first.demo.cart.getSnapshot()).toMatchObject({ lines: [], checkout: null }));
    expect(signatures(first.demo)).toBe(1);
  });

  it("resumed in one and started over in the other, keeps the payment sent", async () => {
    const { first, second } = await declinedInBoth("down");
    await resume(second);
    await within(second.view.container).findByText(CONFIRMING);
    await press(() => within(first.view.container).getByRole("button", { name: "Start over" }));
    await within(first.view.container).findByText(CONFIRMING);
    expect(group(first.demo)).toEqual(group(second.demo));
  });
});

const ELSEWHERE = /already have a payment for this item waiting for an answer/;

/** Buy now on the mint, for a buyer whose cart is the browser's own. */
function openBuyNow(demo: ReturnType<typeof createDemo>) {
  demo.chain.allowances.set(`137:${BOOK.buyer}:${COLLECTION_STORE}`, 10n ** 24n);
  demo.chain.manaBalances.set(`137:${BOOK.buyer}`, 10n ** 24n);
  const [{ asset, listing, display, seen }] = demo.lines as [(typeof demo.lines)[number]];
  const line = { asset, listing, display, seen: { ...seen!, quotedAt: Date.now() } };
  const dialog = (changed: boolean) => (
    <DemoShell demo={demo} path="/shop/item">
      <BuyModal line={line} returnPath="/shop/item" resume={null} onClose={() => {}} changed={changed} />
    </DemoShell>
  );
  const view = render(dialog(false));
  return { view, dialog };
}

async function buyNowWith(method: RegExp) {
  const step = await screen.findByTestId("payment-method-step");
  const row = within(step).getByRole("checkbox", { name: method });
  if (!(row as HTMLInputElement).checked) fireEvent.click(row);
  await press(() => within(screen.getByTestId("payment-method-step")).getByRole("button", { name: "Buy" }));
}

describe("Buy now on an item the cart has a payment without an answer for", () => {
  afterEach(() => localStorage.clear());

  it.each([
    ["MANA", /^Polygon MANA/],
    ["Credits", /Credits/],
  ])("asks for that one to be checked first, and signs nothing, paying with %s", async (_method, row) => {
    await payAndLoseTheAnswer(localStorage);
    cleanup();
    const demo = createDemo({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    openBuyNow(demo);
    await buyNowWith(row);
    expect(await screen.findByText(ELSEWHERE, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toEqual([]);
    expect(demo.relay.posts).toEqual([]);
  });

  it("goes ahead when the cart's payment was stored before payments were kept", async () => {
    const { demo: before } = await payAndLoseTheAnswer(localStorage);
    before.cart.replaceCheckout({ ...before.cart.getSnapshot().checkout!, groups: [{ ...group(before), payment: undefined }] });
    cleanup();
    const demo = createDemo({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    openBuyNow(demo);
    await buyNowWith(/^Polygon MANA/);
    await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
    expect(demo.relay.posts).toHaveLength(1);
  });

  it("the cart, in turn, waits for a Buy now of this tab", async () => {
    const demo = createDemo({ session: "web3", relay: "down", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    openBuyNow(demo);
    await buyNowWith(/^Polygon MANA/);
    await screen.findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    cleanup();
    const { demo: cart } = openCart(memoryStorage(), "ok");
    await press(() => screen.getByTestId("pay-with-mana"));
    await waitFor(() => expect(screen.getByTestId("checkout-group")).toHaveTextContent(ELSEWHERE));
    expect(cart.relay.posts).toEqual([]);
  });
});

describe("Buy now with a MANA payment that got no answer", () => {
  it("says so, and Check again sends the same payment, though the listing changed meanwhile", async () => {
    const demo = createDemo({ session: "web3", relay: "down", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    const { view, dialog } = openBuyNow(demo);
    await buyNowWith(/^Polygon MANA/);
    const pending = await screen.findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    expect(pending).toHaveTextContent(RESEND);
    demo.relay.state.mode = "ok";
    view.rerender(dialog(true));
    await press(() => within(screen.getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" }));
    await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
    expect(demo.relay.posts).toHaveLength(2);
    expect(new Set(sentCalls(demo)).size).toBe(1);
  });
});
