// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemo, demoIdentity, DemoShell, type DemoScenario } from "../checkout/demo";
import type { FakeHandlers } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { BOOK } from "@shop/payment/fixtures";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import CreditsPage from "./CreditsPage";
import { grantedPackArt } from "./packArt";
import { ORDER_NOT_FOUND } from "@dcl/one-ui/apps/shop/credits/payments-stripe";
import { bindBuyNowTopUp, bindTopUpReturn, keepHandoffsOf, stashBuyNowTopUp, stashCartTopUp, stashTopUpReturn, takeTopUpReturn } from "./returns";
import { reportBuyCreditsCancelled, reportBuyCreditsCompleted, reportBuyCreditsPending, reportBuyCreditsStarted, reportRedirectedToStripe } from "../market/lib/funnelEvents";

vi.mock("../market/lib/funnelEvents", async (original) => ({ ...(await original<typeof import("../market/lib/funnelEvents")>()), reportBuyCreditsCancelled: vi.fn(async () => {}), reportBuyCreditsCompleted: vi.fn(async () => {}), reportBuyCreditsPending: vi.fn(async () => {}), reportBuyCreditsStarted: vi.fn(async () => {}), reportRedirectedToStripe: vi.fn(async () => {}) }));

afterEach(() => sessionStorage.clear());

/** The item page the credits page sends a Buy now buyer back to, showing the state it was handed. */
function ItemState() {
  const { state } = useLocation();
  return <p data-testid="item-state">{JSON.stringify(state)}</p>;
}

/** The NAMEs page, showing the state it was handed: `creditsAdded` is what opens Credits added for the NAME it saved. */
function NamesState() {
  const { state } = useLocation();
  return <p data-testid="names-state">{JSON.stringify(state)}</p>;
}

/** The cart, showing the state it was handed: `resumeCheckout` is what makes it pay on its own. */
function CartState() {
  const { state } = useLocation();
  return (
    <>
      <p>CART PAGE</p>
      <p data-testid="cart-state">{JSON.stringify(state)}</p>
    </>
  );
}

function renderCredits(s: Partial<DemoScenario> & { path?: string; handlers?: FakeHandlers } = {}) {
  const demo = createDemo({ session: "web3", ...s });
  const openExternal = vi.fn();
  const onSignIn = vi.fn();
  demo.services.openExternal = openExternal;
  demo.host.onSignIn = onSignIn;
  const shell = (host: ShopWalletHost) => (
    <DemoShell demo={{ ...demo, host }} path={s.path ?? "/shop/credits"} routes={{ "/shop/cart": <CartState />, "/shop/names": <NamesState />, "/shop/items": <p>ITEMS PAGE</p>, "/shop/item/:contract/:item": <ItemState /> }}>
      <CreditsPage />
    </DemoShell>
  );
  const view = render(shell(demo.host));
  const signInAs = (account: string) => view.rerender(shell({ ...demo.host, identity: demoIdentity(account) }));
  return { demo, openExternal, onSignIn, signInAs, ...view };
}

function renderBeforeSession(s: Partial<DemoScenario> & { path: string; handlers?: FakeHandlers }) {
  const demo = createDemo({ session: "web3", ...s });
  const shell = (host: ShopWalletHost) => (
    <DemoShell demo={{ ...demo, host }} path={s.path}>
      <CreditsPage />
    </DemoShell>
  );
  const view = render(shell({ ...demo.host, identity: null, walletKind: null, resolving: true }));
  return { demo, resolve: () => view.rerender(shell(demo.host)) };
}

describe("the credits page", () => {
  it("shows the server's packs in order; the balance and what is on hold live in the Shop's bars, as upstream", async () => {
    renderCredits({ balanceCents: 1234, held: { cents: 90, credits: 9, releasesAtSeconds: null, purchases: [] } });
    const packs = await screen.findAllByTestId("pack");
    expect(screen.queryByTestId("credits-balance")).toBeNull();
    expect(screen.queryByTestId("held-credits")).toBeNull();
    expect(packs.map((p) => within(p).getByRole("button").getAttribute("aria-label"))).toEqual([
      "Buy 40 Credits, $5.99",
      expect.stringMatching(/^Buy 100 Credits, .* more than .* at the entry rate, \$11\.99$/),
      expect.stringMatching(/^Buy 260 Credits, .*\$29\.99$/),
      expect.stringMatching(/^Buy 540 Credits, .*\$59\.99$/),
    ]);
  });

  it("leaves the Credit purchases to the Activity page: none is read or listed here", async () => {
    const { demo } = renderCredits({ handlers: { userCreditOrders: () => ({ orders: [{ id: "o-1", credits: 100, usdCents: 1199, status: "initiated", createdAt: Date.now() }], total: 1 }) } });
    await screen.findAllByTestId("pack");
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(demo.shop.log.map((r) => r.name)).not.toContain("userCreditOrders");
  });

  it("goes from pack to pack with the keyboard without buying any, and buys one with its button", async () => {
    const { openExternal, demo } = renderCredits();
    const group = await screen.findByRole("group", { name: "Credits packs" });
    const radios = within(group).getAllByRole("radio");
    const user = userEvent.setup();
    act(() => radios[0]!.focus());
    for (const [key, at] of [["ArrowRight", 1], ["ArrowRight", 2], ["ArrowRight", 3], ["ArrowLeft", 2]] as const) {
      await user.keyboard(`{${key}}`);
      expect(radios[at]).toHaveFocus();
      expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual(radios.map((_, i) => i === at));
    }
    await user.keyboard(" ");
    expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();

    await user.tab();
    expect(within(group).getByRole("button", { name: /^Buy 260 Credits/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce());
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder").map((r) => (r.body as { packId: string }).packId)).toEqual(["pack_25"]);
  });

  it("leaves for the payment page only once its report has left", async () => {
    let reported: () => void = () => {};
    vi.mocked(reportRedirectedToStripe).mockImplementationOnce(() => new Promise<void>((resolve) => (reported = resolve)));
    const { openExternal } = renderCredits();
    await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[0]!));
    await waitFor(() => expect(reportRedirectedToStripe).toHaveBeenCalled());
    await act(async () => {});
    expect(openExternal).not.toHaveBeenCalled();
    await act(async () => reported());
    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce());
  });

  it("orders once for a press on the card's face", async () => {
    const { openExternal, demo } = renderCredits();
    const pack = (await screen.findAllByTestId("pack"))[0]!;
    await act(async () => fireEvent.click(within(pack).getByText("40")));
    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce());
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder")).toHaveLength(1);
  });

  it("shows the bundled picture when the node's fails to load", async () => {
    renderCredits({ handlers: { packs: () => ({ packs: [{ id: "pack_5", usd: 5.99, credits: 40, order: 1, imageUrl: "https://node.test/gone.png" }] }) } });
    const picture = (await screen.findByTestId("pack")).querySelector("img")!;
    expect(picture.getAttribute("src")).toBe("https://node.test/gone.png");
    fireEvent.error(picture);
    expect(picture.getAttribute("src")).not.toBe("https://node.test/gone.png");
    expect(picture.getAttribute("src")).toBeTruthy();
  });

  it("lists the questions, closed", async () => {
    renderCredits();
    const faq = await screen.findByRole("region", { name: "Learn More About Credits" });
    const items = within(faq).getAllByTestId("faq-item");
    expect(items).toHaveLength(6);
    for (const item of items) {
      expect(item.tagName).toBe("DETAILS");
      expect(item).not.toHaveAttribute("open");
    }
    expect(within(items[4]!).getByText("Do Credits expire?").tagName).toBe("SUMMARY");
  });

  it("marks the pack the catalogue recommends with the featured tag", async () => {
    renderCredits();
    const packs = await screen.findAllByTestId("pack");
    expect(packs.map((p) => within(p).queryByText("Recommended") !== null)).toEqual([false, true, false, false]);
  });

  it("marks the second pack Recommended when the catalogue flags none", async () => {
    const packs = [
      { id: "credits_usd_5", usd: 5, credits: 50, order: 1 },
      { id: "credits_usd_15", usd: 15, credits: 150, order: 2 },
      { id: "credits_usd_25", usd: 25, credits: 250, order: 3 },
    ];
    renderCredits({ handlers: { packs: () => ({ packs }) } });
    const cards = await screen.findAllByTestId("pack");
    expect(cards.map((p) => p.hasAttribute("data-best"))).toEqual([false, true, false]);
    expect(within(cards[1]!).getByText("Recommended")).toBeInTheDocument();
  });

  it("signed out: the packs are visible, choosing one asks to sign in", async () => {
    const { onSignIn } = renderCredits({ session: "signedOut" });
    fireEvent.click((await screen.findAllByTestId("pack"))[1]!);
    expect(onSignIn).toHaveBeenCalled();
  });

  it("the node's card switch off: a note says so in place of the packs, and nothing is ordered", async () => {
    const { demo } = renderCredits({ cardPurchases: "paused" });
    const note = await screen.findByTestId("credits-card-closed");
    expect(note).toHaveAttribute("data-card", "paused");
    expect(note).toHaveTextContent(/paused for now/);
    expect(screen.queryAllByTestId("pack")).toHaveLength(0);
    expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);
  });

  it.each<[string, () => unknown]>([
    ["can't be read", () => ({ status: 503, body: {} })],
    ["are none", () => ({ packs: [] })],
  ])("offers no pack when the node's %s, until Try again reads them", async (_why, failed) => {
    let packs: () => unknown = failed;
    renderCredits({ handlers: { packs: () => packs() } });
    const note = await screen.findByTestId("packs-failed");
    expect(note).toHaveTextContent("The Credits packs couldn't be loaded.");
    expect(screen.queryAllByTestId("pack")).toHaveLength(0);
    packs = () => ({ packs: [{ id: "pack_5", usd: 5.99, credits: 50, order: 1 }] });
    fireEvent.click(within(note).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Buy 50 Credits, $5.99" })).toBeInTheDocument();
    expect(screen.queryByTestId("packs-failed")).toBeNull();
  });

  it("the switch on, or a node without one: the packs, held as skeletons until the read lands", async () => {
    for (const card of ["open", undefined] as const) {
      const { unmount } = renderCredits(card ? { cardPurchases: card } : {});
      expect(screen.queryAllByTestId("pack")).toHaveLength(0);
      expect((await screen.findAllByTestId("pack")).length).toBeGreaterThan(0);
      expect(screen.queryByTestId("credits-card-closed")).toBeNull();
      unmount();
    }
  });

  it("a pack order the switch refuses (closed since the page read it) names the switch, not a failure", async () => {
    const refused = { status: 403, body: { ok: false, message: "card purchases are paused", code: "CARD_PURCHASES_PAUSED" } };
    renderCredits({ handlers: { createPackOrder: () => refused } });
    await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[1]!));
    expect(await screen.findByText(/paused for now/)).toBeInTheDocument();
  });

  it("choosing a pack sends the buyer to the hosted checkout", async () => {
    const { openExternal, demo } = renderCredits();
    const pack = (await screen.findAllByTestId("pack"))[1]!;
    await act(async () => fireEvent.click(pack));
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/demo"));
    expect(demo.shop.log.find((r) => r.name === "createPackOrder")!.body).toMatchObject({ packId: "pack_10", source: "website" });
  });

  it("Stripe return, credited: the grant is shown", async () => {
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100, newBalance: 200 }) } });
    const success = (await screen.findByTestId("credits-success")).textContent;
    expect(success).toContain("Your purchase was successful!");
    expect(success).toContain("100 Credits Added to your account");
    // One announcement, with the amount and without the buttons.
    const said = within(screen.getByTestId("credits-success")).getAllByRole("status");
    expect(said.map((n) => n.textContent)).toEqual(["Your purchase was successful! 100 Credits added to your account. You can find your Credits in your balance."]);
    expect(within(said[0]!).queryByRole("button")).toBeNull();
    // The thumbnail is the pack that was bought, as its own card draws it.
    expect(screen.getByTestId("credits-card-art").querySelector("img")).toHaveAttribute("src", grantedPackArt(100));
  });

  it("Stripe return, credited, for a cart that ran short: back to the cart to resume it", async () => {
    stashTopUpReturn("/shop/cart");
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    await screen.findByText("CART PAGE");
    expect(screen.getByTestId("cart-state")).toHaveTextContent('"resumeCheckout":true');
  });

  it("back from the cart's own top-up order, continued later: the cart waits for a press instead of paying what it holds now", async () => {
    stashCartTopUp({ cart: "a x1", account: BOOK.buyer });
    bindTopUpReturn("o-1");
    // What Continue does on the Activity page.
    keepHandoffsOf("o-1");
    renderCredits({ path: "/shop/credits?order=o-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    await screen.findByText("CART PAGE");
    expect(screen.getByTestId("cart-state")).not.toHaveTextContent("resumeCheckout");
    expect(screen.getByTestId("cart-state")).toHaveTextContent('"topUpOrder":"o-1"');
  });

  it("Stripe return, credited, for a NAME's top-up: back to the NAMEs page, with the Credits the order added", async () => {
    stashTopUpReturn("/shop/names");
    bindTopUpReturn("order-1");
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    const state = JSON.parse((await screen.findByTestId("names-state")).textContent ?? "null");
    // The account the Credits were added to: the NAMEs page shows Credits added only while it is signed in.
    expect(state).toMatchObject({ topUpOrder: "order-1", creditsAdded: 100, creditsFor: BOOK.buyer.toLowerCase() });
  });

  it("Stripe return, credited, for another order: a NAME's way back is not taken, and the grant is shown here", async () => {
    stashTopUpReturn("/shop/names");
    bindTopUpReturn("order-1");
    renderCredits({ path: "/shop/credits?order=order-2", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    expect(await screen.findByTestId("credits-success")).toBeTruthy();
    expect(screen.queryByTestId("names-state")).toBeNull();
    expect(takeTopUpReturn(Date.now(), "order-1")).toBeNull();
  });

  it("Stripe return, credited, for Buy now's top-up: back to the item, with the order it credited", async () => {
    const attempt = stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
    bindBuyNowTopUp(attempt, "order-1");
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    expect(await screen.findByTestId("item-state")).toHaveTextContent('"topUpOrder":"order-1"');
  });

  it("Stripe return, credited, for another order: Buy now's abandoned top-up is not finished, and is dropped", async () => {
    const attempt = stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
    bindBuyNowTopUp(attempt, "order-1");
    renderCredits({ path: "/shop/credits?order=order-2", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    expect(await screen.findByTestId("credits-success")).toBeTruthy();
    expect(screen.queryByTestId("item-state")).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
  });

  it("a pack bought here finishes nothing an earlier purchase left behind", async () => {
    stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
    const { openExternal } = renderCredits();
    await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[0]!));
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
    expect(takeTopUpReturn()).toBeNull();
  });

  it("a pack whose checkout can't start takes nobody's way back", async () => {
    const attempt = stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
    bindBuyNowTopUp(attempt, "order-1");
    const { openExternal } = renderCredits({ handlers: { createPackOrder: () => ({ status: 500, body: { error: "down" } }) } });
    await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[0]!));
    await waitFor(() => expect(screen.queryByTestId("credits-hero")).toBeNull());
    expect(openExternal).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).not.toBeNull();
    expect(takeTopUpReturn(Date.now(), "order-1")?.path).toBe("/shop/item/0xc0/7?buy=resume");
  });

  describe("the browser's Back from Stripe", () => {
    const comeBack = (persisted: boolean) => act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted })));

    it("finds the packs ready to buy again", async () => {
      const { openExternal } = renderCredits();
      await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[0]!));
      await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(1));
      // The page is still there while the checkout opens.
      await comeBack(false);
      expect(screen.getByText("Redirecting to secure checkout…")).toBeInTheDocument();
      await comeBack(true);
      expect(screen.queryByText("Redirecting to secure checkout…")).toBeNull();
      await act(async () => fireEvent.click(screen.getAllByTestId("pack")[1]!));
      await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
    });

    it("keeps the wait of a pack pressed after it: the first one's failure is not its own", async () => {
      const page = await packsAnsweredLater();
      await page.press(0);
      await comeBack(true);
      await page.press(1);
      await page.answer(0, { status: 500, body: { error: "down" } });
      expect(screen.getByText("Redirecting to secure checkout…")).toBeInTheDocument();
      expect(screen.queryByTestId("credits-error")).toBeNull();
      await page.answer(1);
      expect(page.openExternal.mock.calls).toEqual([["https://checkout.stripe.com/c/pay/1"]]);
    });
  });

  /** Packs whose orders are answered when the test says so, in the order they were pressed. */
  async function packsAnsweredLater() {
    const answers: ((created: unknown) => void)[] = [];
    const { openExternal, signInAs } = renderCredits({ handlers: { createPackOrder: () => new Promise((resolve) => void answers.push(resolve)) } });
    return {
      openExternal,
      signInAs,
      async press(nth: number) {
        await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[nth]!));
        await waitFor(() => expect(answers).toHaveLength(nth + 1));
      },
      async answer(nth: number, created: unknown = { orderId: `order-${nth}`, url: `https://checkout.stripe.com/c/pay/${nth}` }) {
        await act(async () => answers[nth]!(created));
        // The answer's own steps, all of them: what must not happen would have by now.
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
      },
    };
  }

  describe.each<[string, (page: Awaited<ReturnType<typeof packsAnsweredLater>>) => void]>([
    ["the browser's Back from Stripe", () => void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))],
    ["signing in with another account", (page) => page.signInAs("0x00000000000000000000000000000000000000c4")],
  ])("a pack pressed before %s", (_, leave) => {
    it.each([
      ["answered", undefined],
      ["refused", { status: 500, body: { error: "down" } }],
    ])("and %s after it opens no checkout and is no error: the packs stay", async (_answered, created) => {
      const page = await packsAnsweredLater();
      await page.press(0);
      await act(async () => leave(page));
      expect(screen.queryByText("Redirecting to secure checkout…")).toBeNull();
      await page.answer(0, created);
      expect(page.openExternal).not.toHaveBeenCalled();
      expect(screen.queryByTestId("credits-error")).toBeNull();
      expect(screen.getAllByTestId("pack").length).toBeGreaterThan(0);
    });
  });

  it("paid but not landed yet: 'on the way', never an error", async () => {
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "pending" }) } });
    expect((await screen.findByTestId("credits-pending")).textContent).toContain("Your Credits are on the way");
    // The message is announced; its buttons are beside it, not part of it.
    expect(within(screen.getByTestId("credits-pending")).queryAllByRole("button")).toEqual([]);
    expect(screen.getByRole("button", { name: "Got it" })).toBeInTheDocument();
  });

  it("uses neutral wording when the order is still unconfirmed at the polling deadline", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "processing" }) } });
      await act(async () => vi.advanceTimersByTimeAsync(65_000));
      expect(screen.getByTestId("credits-pending")).toHaveTextContent("We couldn’t confirm your payment yet.");
      expect(screen.getByTestId("credits-pending")).not.toHaveTextContent("Your payment went through");
      expect(within(screen.getByTestId("credits-pending")).getByRole("link", { name: "Activity" })).toHaveAttribute("href", "/shop/activity");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an order nobody made ends on 'we couldn't find it', never on 'your payment went through'", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderCredits({ path: "/shop/credits?order=made-up", handlers: { packOrder: () => ({ status: 404, body: { ok: false, error: ORDER_NOT_FOUND, message: ORDER_NOT_FOUND } }) } });
      // Past the grace a lagging replica needs, while the poll would still be waiting for a payment.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      // For this account: the node answers the same for an order another account paid for.
      expect((await screen.findByTestId("credits-error")).textContent).toContain(
        "We couldn't find that Credits purchase for this account. If you paid with another account, sign in with it to see your Credits.",
      );
      expect(screen.queryByTestId("credits-pending")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed grant says so; an unpaid order goes back to the packs with the canceled note", async () => {
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "failed", error: "declined" }) } });
    expect((await screen.findByTestId("credits-error")).textContent).toContain("We couldn't add your Credits");
    expect(within(screen.getByTestId("credits-error")).queryAllByRole("button")).toEqual([]);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("Stripe return on a full page load: waits for the session, then checks a signed-in buyer's order", async () => {
    const { demo, resolve } = renderBeforeSession({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100 }) } });
    expect(screen.queryByTestId("credits-error")).toBeNull();
    resolve();
    expect((await screen.findByTestId("credits-success")).textContent).toContain("100 Credits Added to your account");
    expect(screen.queryByText(/you're signed out/)).toBeNull();
    expect(demo.shop.log.some((r) => r.name === "packOrder" && r.params.orderId === "order-1")).toBe(true);
  });

  it("Stripe return on a full page load, truly signed out: says so once the session is read, and checks nothing", async () => {
    const { demo, resolve } = renderBeforeSession({ session: "signedOut", path: "/shop/credits?order=order-1" });
    expect(screen.queryByTestId("credits-error")).toBeNull();
    resolve();
    expect((await screen.findByTestId("credits-error")).textContent).toContain("Your payment went through, but you're signed out");
    expect(demo.shop.log.some((r) => r.name === "packOrder")).toBe(false);
  });

  it("canceled at Stripe: the order is retired and the packs come back with a note", async () => {
    const { demo } = renderCredits({ path: "/shop/credits?order=order-9&canceled=1", handlers: { cancelPackOrder: () => ({ ok: true }) } });
    await screen.findByText(/^Payment canceled/);
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "cancelPackOrder" && r.params.orderId === "order-9")).toBe(true));
  });
});

describe("when a pack is bought on the credits page", () => {
  const reports = [reportBuyCreditsStarted, reportRedirectedToStripe, reportBuyCreditsCompleted, reportBuyCreditsCancelled, reportBuyCreditsPending].map((fn) => vi.mocked(fn));
  const counts = () => reports.map((fn) => fn.mock.calls.length);
  const clear = () => reports.forEach((fn) => fn.mockClear());

  it("should report the start and the redirect once each when a pack is chosen", async () => {
    clear();
    const { openExternal } = renderCredits();
    await act(async () => fireEvent.click((await screen.findAllByTestId("pack"))[1]!));
    await waitFor(() => expect(openExternal).toHaveBeenCalled());
    expect(counts()).toEqual([1, 1, 0, 0, 0]);
  });

  it("should report the purchase once when the buyer comes back and the Credits were added", async () => {
    clear();
    renderCredits({ path: "/shop/credits?order=order-1", handlers: { packOrder: () => ({ status: "credited", creditsGranted: 100, newBalance: 200 }) } });
    await screen.findByTestId("credits-success");
    expect(counts()).toEqual([0, 0, 1, 0, 0]);
  });

  it("should report a cancellation once when the buyer comes back without paying", async () => {
    clear();
    renderCredits({ path: "/shop/credits?order=order-9&canceled=1", handlers: { cancelPackOrder: () => ({ ok: true }) } });
    await screen.findByText(/^Payment canceled/);
    expect(counts()).toEqual([0, 0, 0, 1, 0]);
    expect(vi.mocked(reportBuyCreditsCancelled)).toHaveBeenCalledWith("order-9");
  });
});
