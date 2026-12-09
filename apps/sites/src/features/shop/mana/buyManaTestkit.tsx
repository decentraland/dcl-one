// Test helpers for the surfaces that buy MANA by card: a Shop client whose Transak routes answer what a test says,
// the widget's messages, and the page's visibility.

import { act, screen } from "@testing-library/react";

import { createShopClient } from "@shop/api/shop";

export const WIDGET = "https://global-stg.transak.com/?sessionId=s-1";

export type Answer = { status: number; body: unknown };

/** The node's order read: Transak's order two envelopes down. */
export const nodeOrder = (order: { id: string } & Record<string, unknown>): Answer => ({
  status: 200,
  body: { ok: true, data: { meta: { orderId: order.id }, data: order } },
});

/**
 * A Shop client answering the widget URL, and each order read with what `answer` says for that order now (status 0:
 * the request never reached the node). Records every path it was sent.
 */
export function transakNode(answer: (orderId: string) => Answer = (id) => nodeOrder({ id, status: "PROCESSING" })) {
  const sent: string[] = [];
  const state = { answer };
  const client = createShopClient({
    base: "http://shop.test",
    mode: "canonical",
    signer: null,
    transport: async (request) => {
      const path = new URL(request.url).pathname;
      sent.push(path);
      if (path === "/shop-api/v1/transak/widget-url") return { status: 200, body: JSON.stringify({ ok: true, data: WIDGET }) };
      const id = /^\/shop-api\/v1\/transak\/orders\/(.+)$/.exec(path)?.[1];
      if (!id) throw new Error(`Unexpected request: ${path}`);
      const reply = state.answer(decodeURIComponent(id));
      if (reply.status === 0) throw new TypeError("Failed to fetch");
      return { status: reply.status, body: JSON.stringify(reply.body) };
    },
  });
  return {
    client,
    /** How many times `orderId` was read. */
    reads: (orderId: string) => sent.filter((path) => path === `/shop-api/v1/transak/orders/${orderId}`).length,
    /** How many times Transak's checkout was asked for. */
    widgets: () => sent.filter((path) => path === "/shop-api/v1/transak/widget-url").length,
    /** From now on, order reads answer this. */
    answer: (next: (orderId: string) => Answer) => {
      state.answer = next;
    },
  };
}

/** A message from the widget's frame, as the Transak SDK reads it. */
export function widgetSays(event_id: string, data?: unknown) {
  const frame = screen.getByTitle("Transak checkout") as HTMLIFrameElement;
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { event_id, data }, origin: new URL(WIDGET).origin, source: frame.contentWindow }));
  });
}

/** The page shown or hidden, as `document.visibilityState` reports it. `null` puts the browser's own back. */
export function setVisibility(state: "visible" | "hidden" | null) {
  act(() => {
    if (state === null) Reflect.deleteProperty(document, "visibilityState");
    else Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** Another tab changed `key`: the store as it now is, and the event that tab's write fires here. */
export function anotherTabWrites(key: string, newValue: string | null) {
  const oldValue = localStorage.getItem(key);
  act(() => {
    if (newValue === null) localStorage.removeItem(key);
    else localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
  });
}

/** Waits `ms` of real time. */
export const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
