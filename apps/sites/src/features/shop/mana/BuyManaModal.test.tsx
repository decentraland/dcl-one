// @vitest-environment jsdom
import "../test-setup";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createShopClient, type ShopClient } from "@shop/api/shop";

const clients = vi.hoisted(() => ({ signed: null as ShopClient | null }));
vi.mock("@/data/lib/auth/shop-client", () => ({
  sitesShopClient: () => clients.signed,
}));

import BuyManaModal from "./BuyManaModal";

const ACCOUNT = "0x4e9c4a2502fdf71e93ed8ed6ca9ddbd891d6f295";
const WIDGET = "https://global-stg.transak.com/?sessionId=s-1";
const HASH = `0x${"ab".repeat(32)}`;

type Answer = { status: number; body: unknown };

/** The node's order read: Transak's order two envelopes down (`order` in services/catalyst/shop/src/market/transak.rs). */
const nodeOrder = (order: { id: string } & Record<string, unknown>) => ({ ok: true, data: { meta: { orderId: order.id }, data: order } });

/** A Shop client answering the Transak routes from `answers`, recording what it was sent. */
function stub(answers: { widget?: Answer; orders?: Answer[] }) {
  const sent: { path: string; body: unknown }[] = [];
  const orders = [...(answers.orders ?? [])];
  const client = createShopClient({
    base: "http://shop.test",
    mode: "canonical",
    signer: null,
    transport: async (request) => {
      const path = new URL(request.url).pathname;
      sent.push({ path, body: request.body ? JSON.parse(request.body) : null });
      const answer =
        path === "/shop-api/v1/transak/widget-url"
          ? answers.widget
          : path.startsWith("/shop-api/v1/transak/orders/")
            ? (orders.length > 1 ? orders.shift() : orders[0])
            : undefined;
      if (!answer) throw new Error(`Unexpected request: ${path}`);
      // Status 0: the request never reached the node.
      if (answer.status === 0) throw new TypeError("Failed to fetch");
      return { status: answer.status, body: JSON.stringify(answer.body) };
    },
  });
  return { client, sent };
}

function show(props: { network?: "ethereum" | "polygon"; onClose?: () => void; followMs?: number } = {}) {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <BuyManaModal account={ACCOUNT} pollMs={10} followMs={props.followMs} onClose={props.onClose ?? (() => undefined)} network={props.network} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

/** A message from the widget's frame, as the Transak SDK reads it. */
function widgetSays(event_id: string, data?: unknown, over: { origin?: string; source?: Window | null } = {}) {
  const frame = screen.getByTitle("Transak checkout") as HTMLIFrameElement;
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { event_id, data }, origin: over.origin ?? new URL(WIDGET).origin, source: over.source === undefined ? frame.contentWindow : over.source }));
  });
}

async function openWidget(amount = "$100") {
  fireEvent.click(screen.getByRole("button", { name: amount }));
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByTitle("Transak checkout");
}

describe("BuyManaModal", () => {
  it("opens Transak's widget for the account, network and amount picked", async () => {
    const { client, sent } = stub({ widget: { status: 200, body: { ok: true, data: WIDGET } } });
    clients.signed = client;
    show({ network: "ethereum" });
    expect(screen.getByRole("radio", { name: /Ethereum MANA/ })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: /Polygon MANA/ }));
    await openWidget("$250");
    expect(screen.getByTitle("Transak checkout")).toHaveAttribute("src", WIDGET);
    expect(sent).toEqual([
      { path: "/shop-api/v1/transak/widget-url", body: { walletAddress: ACCOUNT, defaultNetwork: "polygon", fiatAmount: 250, fiatCurrency: "USD", productsAvailed: "BUY" } },
    ]);
  });

  it("follows a paid order to its delivery, then refreshes the balances that show it", async () => {
    const { client, sent } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [
        { status: 200, body: nodeOrder({ id: "o-1", status: "PROCESSING" }) },
        { status: 200, body: nodeOrder({ id: "o-1", status: "COMPLETED", transactionHash: HASH }) },
      ],
    });
    clients.signed = client;
    const { invalidate } = show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-1", status: "AWAITING_PAYMENT_FROM_USER", cryptoAmount: 512.5, network: "polygon" });
    expect(screen.getByTitle("Transak checkout")).toBeInTheDocument();
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { id: "o-1", status: "PROCESSING" });
    expect(await screen.findByRole("heading", { name: "Your MANA is on its way" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Transak is sending 512.5 MANA to your wallet on Polygon.");
    expect(await screen.findByRole("heading", { name: "Your MANA arrived" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("512.5 MANA is in your wallet on Polygon.");
    expect(screen.getByRole("link", { name: "View transaction" }).getAttribute("href")).toMatch(new RegExp(`polygonscan\\.com/tx/${HASH}$`));
    expect(sent.filter((r) => r.path === "/shop-api/v1/transak/orders/o-1")).toHaveLength(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["shop-mana-balance"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["private", ACCOUNT, "account", "mana-balance", "polygon"] });
  });

  it("stops following an order the node won't read, says the MANA still arrives, and offers no second purchase", async () => {
    const { client, sent } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 401, body: { error: "Unauthorized" } }],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { id: "o-3", status: "PROCESSING", cryptoAmount: 80, network: "polygon" });
    expect(await screen.findByRole("heading", { name: "We stopped checking this order" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("If Transak took your payment, 80 MANA still arrives in your wallet on Polygon");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.filter((r) => r.path === "/shop-api/v1/transak/orders/o-3")).toHaveLength(1);
  });

  it("keeps following through a server failure, reading again later", async () => {
    const { client, sent } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [
        { status: 503, body: { error: "Service Unavailable" } },
        { status: 200, body: nodeOrder({ id: "o-4", status: "COMPLETED", transactionHash: HASH }) },
      ],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { id: "o-4", status: "PROCESSING", network: "polygon" });
    expect(await screen.findByRole("heading", { name: "Your MANA arrived" })).toBeInTheDocument();
    expect(sent.filter((r) => r.path === "/shop-api/v1/transak/orders/o-4")).toHaveLength(2);
  });

  it("stops checking an order still on its way once it has followed it long enough", async () => {
    const { client, sent } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 200, body: nodeOrder({ id: "o-5", status: "PROCESSING" }) }],
    });
    clients.signed = client;
    show({ followMs: 5 });
    await openWidget();
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { id: "o-5", status: "PROCESSING", network: "polygon" });
    expect(await screen.findByRole("heading", { name: "We stopped checking this order" })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent.filter((r) => r.path === "/shop-api/v1/transak/orders/o-5")).toHaveLength(1);
  });

  it("hears only the widget's own frame and origin", async () => {
    const { client } = stub({ widget: { status: 200, body: { ok: true, data: WIDGET } } });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_FAILED", { id: "o-1" }, { origin: "https://evil.test" });
    widgetSays("TRANSAK_ORDER_FAILED", { id: "o-1" }, { source: window });
    expect(screen.getByTitle("Transak checkout")).toBeInTheDocument();
  });

  it("offers to try again after a failed payment, and goes back to the amount", async () => {
    const { client } = stub({ widget: { status: 200, body: { ok: true, data: WIDGET } } });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_FAILED", { id: "o-2", status: "FAILED" });
    expect(await screen.findByRole("heading", { name: "The payment didn't go through" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("goes back to the amount when the widget is closed before any order", async () => {
    const { client } = stub({ widget: { status: 200, body: { ok: true, data: WIDGET } } });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("goes back to the amount when the widget closes on an order the node says is still waiting for payment", async () => {
    const { client, sent } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 200, body: nodeOrder({ id: "o-6", status: "AWAITING_PAYMENT_FROM_USER" }) }],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-6", status: "AWAITING_PAYMENT_FROM_USER", network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    await waitFor(() => expect(sent.filter((r) => r.path === "/shop-api/v1/transak/orders/o-6")).toHaveLength(1));
    const continueButton = () => screen.getByText("Continue").closest("button") as HTMLButtonElement;
    await waitFor(() => expect(continueButton().disabled).toBe(false));
    expect(screen.queryByTitle("Transak checkout")).toBeNull();
  });

  it("follows an order the buyer paid when the widget closes before reporting the payment", async () => {
    const { client } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 200, body: nodeOrder({ id: "o-7", status: "PROCESSING" }) }],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-7", status: "AWAITING_PAYMENT_FROM_USER", network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(await screen.findByRole("heading", { name: "Your MANA is on its way" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("follows the order when the read on close fails, and never offers Continue for it", async () => {
    const { client } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [
        { status: 503, body: { error: "Service Unavailable" } },
        { status: 200, body: nodeOrder({ id: "o-8", status: "PROCESSING" }) },
      ],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-8", status: "AWAITING_PAYMENT_FROM_USER", network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(await screen.findByRole("heading", { name: "Your MANA is on its way" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("shows the delivery when the read on close finds the order already completed", async () => {
    const { client } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 200, body: nodeOrder({ id: "o-9", status: "COMPLETED", transactionHash: HASH }) }],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-9", status: "AWAITING_PAYMENT_FROM_USER", cryptoAmount: 40, network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(await screen.findByRole("heading", { name: "Your MANA arrived" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("stops checking, never offering Continue, when the node doesn't know the order on close", async () => {
    const { client } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [{ status: 404, body: { error: "Not Found" } }],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-10", status: "AWAITING_PAYMENT_FROM_USER", network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(await screen.findByRole("heading", { name: "We stopped checking this order" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("follows the order when the read on close never reaches the node", async () => {
    const { client } = stub({
      widget: { status: 200, body: { ok: true, data: WIDGET } },
      orders: [
        { status: 0, body: null },
        { status: 200, body: nodeOrder({ id: "o-11", status: "PROCESSING" }) },
      ],
    });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_CREATED", { id: "o-11", status: "AWAITING_PAYMENT_FROM_USER", network: "polygon" });
    widgetSays("TRANSAK_WIDGET_CLOSE");
    expect(await screen.findByRole("heading", { name: "Your MANA is on its way" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("says it can't follow a payment for an order the widget never named, instead of spinning", async () => {
    const { client } = stub({ widget: { status: 200, body: { ok: true, data: WIDGET } } });
    clients.signed = client;
    show();
    await openWidget();
    widgetSays("TRANSAK_ORDER_SUCCESSFUL", { status: "PROCESSING" });
    expect(await screen.findByRole("heading", { name: "We stopped checking this order" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("names Transak's limits when the widget can't open, without promising that trying again helps", async () => {
    const { client } = stub({ widget: { status: 500, body: { error: "Error getting widget, status: 400" } } });
    clients.signed = client;
    show();
    fireEvent.click(screen.getByRole("button", { name: "$50" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Its limits depend on the amount, your country and your card.");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/try again/i);
  });

  it("says card purchases are off when the node answers 503, and keeps the dialog usable", async () => {
    const { client } = stub({ widget: { status: 503, body: { error: "Service Unavailable", source: "transak" } } });
    clients.signed = client;
    show();
    fireEvent.click(screen.getByRole("button", { name: "$50" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Card purchases aren't available right now.");
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });
});
