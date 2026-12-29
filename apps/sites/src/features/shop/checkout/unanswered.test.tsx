// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { batchAuthorization } from "@dcl/one-ui/apps/shop/checkout/fakes";
import type { Hex } from "viem";
import type { CartStorage } from "@shop/cart/storage";
import { BOOK, storeMint } from "@shop/payment/fixtures";
import { decodeExecuteMetaTransaction } from "@dcl/one-ui/apps/shop/checkout/chain/metatx";
import BuyModal, { resetBuyNowCarts } from "../detail/components/BuyModal";
import CartPage from "./CartPage";
import { createDemo, DemoShell, type DemoScenario } from "./demo";

const COLLECTION_STORE = "0x214ffc0f0103735728dc66b61a22e4f163e275ae";
const RAN: Hex = `0x${"a2".repeat(32)}`;
const RESEND = /didn't get an answer about this payment\. Check again to send the same payment once more/;
const WAIT = /Too many fee-free requests/;
const UNKNOWN = /can't tell whether this payment went through, and it can't be sent again from here/;

function memoryStorage(): CartStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

/** The buyer's cart in one tab of a browser that keeps `storage`: a mint to pay in MANA from their own wallet. */
function openCart(storage: CartStorage, relay: DemoScenario["relay"], tweak: (demo: ReturnType<typeof createDemo>) => void = () => {}, over: Partial<DemoScenario> = {}) {
  const demo = createDemo({ ...over, session: "web3", storage, relay, lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", method: "mana" }] });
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
  // It may have been charged: the cart warns, once.
  const said = await screen.findByText("A purchase from this cart is still being confirmed");
  expect(said.closest<HTMLElement>("[data-tone]")?.dataset.tone).toBe("warning");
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
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(RESEND);
    expect(screen.getAllByText(RESEND)).toHaveLength(1);
  });

  it("after a reload, Check again sends the payment signed before and completes the purchase", async () => {
    const { demo: before, storage } = await payAndLoseTheAnswer();
    cleanup();
    const { demo } = openCart(storage, "ok");
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(RESEND);
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(sentCalls(demo)).toEqual(sentCalls(before));
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toEqual([]);
    expect(demo.cart.getSnapshot().lines).toEqual([]);
  });

  it.each(["bought", "replaced by another call"] as const)("%s, and checked by the buyer while the page still checks it, ends the same way in both", async (ending) => {
    const { demo: before, storage } = await payAndLoseTheAnswer();
    const { payment } = group(before);
    cleanup();
    const reads: (() => void)[] = [];
    const { demo } = openCart(storage, "ok", (d) => {
      const bought = ending === "bought";
      d.evidence.execute(COLLECTION_STORE, BOOK.buyer, bought ? decodeExecuteMetaTransaction("functionSignature", payment!.data as Hex)!.functionData : "0xbeef", RAN);
      const { finalized } = d.evidence;
      d.evidence.finalized = async (chainId) => {
        await new Promise<void>((resolve) => reads.push(resolve));
        return finalized(chainId);
      };
    });
    await waitFor(() => expect(reads).toHaveLength(1));
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads.forEach((answer) => answer()));
    if (ending === "bought") {
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
      expect(demo.cart.getSnapshot()).toMatchObject({ lines: [], checkout: null });
    } else {
      await screen.findByText(FAILED);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.cart.getSnapshot().lines).toHaveLength(1);
      expect(group(demo).status).toBe("failed");
    }
    expect(demo.relay.posts).toEqual([]);
  });

  it("read slowly by the page while the buyer turned to Credits, leaves their top-up open", async () => {
    const { storage } = await payAndLoseTheAnswer();
    cleanup();
    let answer: (() => void) | undefined;
    const { demo } = openCart(
      storage,
      "ok",
      (d) => {
        d.evidence.execute(COLLECTION_STORE, BOOK.buyer, "0xbeef", RAN);
        const { finalized } = d.evidence;
        d.evidence.finalized = async (chainId) => {
          if (!answer) await new Promise<void>((resolve) => (answer = resolve));
          return finalized(chainId);
        };
      },
      { authorize: "insufficient" },
    );
    await waitFor(() => expect(answer).toBeDefined());
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await screen.findByText(FAILED);
    fireEvent.click(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Close" }));
    act(() => demo.cart.setMethod(demo.lines[0]!.id, "credits"));
    await press(() => screen.getByTestId("pay-with-credits"));
    await screen.findByTestId("cart-checkout-insufficient");
    await act(async () => answer!());
    expect(screen.getByTestId("cart-checkout-insufficient")).toBeInTheDocument();
  });

  it("read slowly by the page while the buyer paid again, leaves what became of the next payment", async () => {
    const { storage } = await payAndLoseTheAnswer();
    cleanup();
    let answer: (() => void) | undefined;
    const { demo } = openCart(storage, "refuse", (d) => {
      Object.assign(d.relay.state, { refuseStatus: 429, refuseEvidence: false, refuseBody: { code: "rate_limited" } });
      d.services.relayerUrl = "https://throttled-next.test/transactions-api/v1";
      d.evidence.execute(COLLECTION_STORE, BOOK.buyer, "0xbeef", RAN);
      const { finalized } = d.evidence;
      d.evidence.finalized = async (chainId) => {
        if (!answer) await new Promise<void>((resolve) => (answer = resolve));
        return finalized(chainId);
      };
    });
    await waitFor(() => expect(answer).toBeDefined());
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await screen.findByText(FAILED);
    fireEvent.click(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Close" }));
    await press(() => screen.getByTestId("pay-with-mana"));
    await waitFor(() => expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(WAIT));
    const next = group(demo);
    await act(async () => answer!());
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(WAIT);
    expect(group(demo)).toEqual(next);
  });

  it("sent, seen bought by the page while the buyer's own check finds no receipt, completes the purchase", async () => {
    const storage = memoryStorage();
    const { demo: before } = openCart(storage, "ok", (d) => void (d.relay.state.confirm = "none"));
    await press(() => screen.getByTestId("pay-with-mana"));
    await waitFor(() => expect(group(before).txHash).toBeTruthy());
    await waitFor(() => expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled());
    const hash = group(before).txHash!.toLowerCase();
    cleanup();
    const reads: (() => void)[] = [];
    const { demo } = openCart(storage, "ok", (d) => {
      const receipt = d.chain.receipt.bind(d.chain);
      d.chain.receipt = async (...args) => {
        const first = reads.length === 0;
        if (reads.length < 2) await new Promise<void>((resolve) => reads.push(resolve));
        if (!first) return null;
        d.chain.receipts.set(hash, "success");
        return receipt(...args);
      };
    });
    await waitFor(() => expect(reads).toHaveLength(1));
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => reads[0]!());
    await waitFor(() => expect(group(demo).status).toBe("confirmed"));
    await act(async () => reads[1]!());
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(demo.cart.getSnapshot()).toMatchObject({ lines: [], checkout: null });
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
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(/Check again to see if it went through\./);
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
    await waitFor(() => expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(WAIT));
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + 5 * 60_000);
    demo.relay.state.mode = mode;
    await press(() => screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(demo.relay.posts).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId("cart-unfinished")).not.toHaveTextContent(WAIT));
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
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(UNKNOWN);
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

const FAILED = /Oops! Something went wrong/;

describe("a cart whose Credits payment got no answer", () => {
  const CONFIRMING = "A purchase from this cart is still being confirmed";
  const CREDIT = `0x${"a1".repeat(32)}`;
  const HAT = "137:0x000000000000000000000000000000000000c011:item:7|trade";
  const listed = (status: string, txHash: string | null = null) => ({ id: `${CREDIT}:0`, status, usdCents: 115, createdAt: 1, txHash });

  /** The cart in one tab of a browser that keeps `storage`: a mint to pay with Credits. `history` is what the node lists of the buyer's purchases. */
  function openCreditsCart(storage: CartStorage, relay: DemoScenario["relay"], history: unknown[], credit = CREDIT) {
    const demo = createDemo({
      session: "web3",
      storage,
      relay,
      lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", method: "credits" }],
      handlers: {
        userPurchases: () => ({ purchases: history, total: history.length }),
        authorizeCreditBatch: ({ body }) => batchAuthorization((body as { items: { usdPriceCents: number }[] }).items, credit),
      },
    });
    demo.cart.setQuantity(demo.lines[0]!.id, 1);
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    return demo;
  }
  /** What left this browser: the credits asked for, the payments relayed, and the wallet's signatures. */
  const sent = (demo: ReturnType<typeof createDemo>) => ({
    credits: demo.shop.log.filter((r) => r.name === "authorizeCreditBatch").length,
    relayed: demo.relay.posts.length,
    signed: demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").length,
  });
  const checkAgain = () => screen.getByRole("button", { name: "Check again" });

  it("completes the purchase on Check again once the credit was spent, with nothing paid twice", async () => {
    const history = [listed("PENDING")];
    const demo = openCreditsCart(memoryStorage(), "down", history);
    await press(() => screen.getByTestId("pay-with-credits"));
    await screen.findByText(CONFIRMING);
    await press(checkAgain);
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    expect(screen.getByText(CONFIRMING)).toBeInTheDocument();
    history[0] = listed("SETTLED", RAN);
    await press(checkAgain);
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(demo.cart.getSnapshot()).toMatchObject({ lines: [], checkout: null });
    expect(sent(demo)).toEqual({ credits: 1, relayed: 1, signed: 1 });
  }, 20_000);

  // What an earlier visit left in the browser. An older one kept no `attemptId`.
  const kept = {
    id: `${BOOK.buyer}:1790337600000`,
    account: BOOK.buyer,
    createdAt: 1790337600000,
    groups: [
      {
        keyId: `credits|137|${COLLECTION_STORE}|storeBuy`,
        key: { method: "credits", chainId: 137, contract: COLLECTION_STORE, call: { kind: "storeBuy" } },
        lineIds: [HAT],
        status: "submitted",
        creditIds: [CREDIT],
        txHash: null,
        failure: null,
        updatedAt: 1790337600000,
        attempts: 1,
        attemptId: "4lz27suvdtk",
      },
    ],
  };
  const visits: [string, unknown][] = [
    ["a visit before", kept],
    ["an older visit", { ...kept, groups: [{ ...kept.groups[0]!, attemptId: undefined }] }],
  ];
  /** A browser whose cart is still waiting on the payment `checkout` keeps. */
  function waitingSince(checkout: unknown) {
    const storage = memoryStorage();
    storage.setItem(`dcl-shop-checkout:v1:${BOOK.buyer}`, JSON.stringify(checkout));
    return storage;
  }

  it.each(visits)("left waiting by %s, completes by itself when opened again once the credit was spent", async (_visit, checkout) => {
    const demo = openCreditsCart(waitingSince(checkout), "ok", [listed("SETTLED", RAN)]);
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(demo.cart.getSnapshot()).toMatchObject({ lines: [], checkout: null });
    expect(sent(demo)).toEqual({ credits: 0, relayed: 0, signed: 0 });
  }, 20_000);

  it.each(visits)("left waiting by %s, can be paid again once the credit expired unspent", async (_visit, checkout) => {
    const demo = openCreditsCart(waitingSince(checkout), "ok", [listed("EXPIRED")], `0x${"b2".repeat(32)}`);
    await screen.findByText("A purchase from this cart didn't finish");
    expect(screen.queryByText(CONFIRMING)).toBeNull();
    expect(sent(demo)).toEqual({ credits: 0, relayed: 0, signed: 0 });
    await press(() => screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(sent(demo)).toEqual({ credits: 1, relayed: 1, signed: 1 });
  }, 20_000);

  it.each(visits)("left waiting by %s, keeps waiting and starts nothing while the credit is still reserved", async (_visit, checkout) => {
    const demo = openCreditsCart(waitingSince(checkout), "ok", [listed("PENDING")]);
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "userPurchases")).toBe(true));
    await press(checkAgain);
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    expect(screen.getByText(CONFIRMING)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
    expect(sent(demo)).toEqual({ credits: 0, relayed: 0, signed: 0 });
  }, 20_000);
});

describe("a cart whose MANA payment was declined, then paid with Credits", () => {
  async function declinedThenCredits(relay: DemoScenario["relay"], over: Partial<DemoScenario> = {}) {
    const { demo } = openCart(memoryStorage(), relay, (d) => void (d.wallet.next = "reject"), over);
    await press(() => screen.getByTestId("pay-with-mana"));
    const declined = (await failurePanel()).textContent;
    fireEvent.click(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull());
    act(() => demo.cart.setMethod(demo.lines[0]!.id, "credits"));
    await press(() => screen.getByTestId("pay-with-credits"));
    return { demo, declined };
  }
  const failurePanel = async () => (await screen.findByText(FAILED), screen.getByTestId("cart-checkout"));

  it("and unanswered, shows only that it is being confirmed", async () => {
    await declinedThenCredits("down");
    await screen.findByText("A purchase from this cart is still being confirmed");
    const checkAgain = () => screen.getByRole("button", { name: "Check again" });
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    expect(screen.queryByText(FAILED)).toBeNull();
    await press(checkAgain);
    await waitFor(() => expect(checkAgain()).toBeEnabled());
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("and refused, shows why the Credits weren't taken, not the decline", async () => {
    const { declined } = await declinedThenCredits("ok", { authorize: "disabled" });
    expect((await failurePanel()).textContent).not.toBe(declined);
  });
});

describe("a cart whose MANA payment was declined, open in two tabs", () => {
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
    await waitFor(() => expect(screen.getByTestId("cart-unfinished")).toHaveTextContent(ELSEWHERE));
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
