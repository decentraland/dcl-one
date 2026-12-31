// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { READ_TIMEOUT_MS } from "@web-core/bounded";
import { createDemo, demoIdentity, DemoShell, type DemoScenario } from "../checkout/demo";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { BOOK } from "@shop/payment/fixtures";
import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { bindBuyNowTopUp, bindTopUpReturn, stashBuyNowTopUp, stashCartTopUp, stashTopUpReturn, takePressedCart, takeTopUpReturn } from "../credits/returns";
import ActivityPage from "./ActivityPage";
import BuyStatusPage from "./BuyStatusPage";
import { saveReceipt, type SuccessNavState } from "./receipt";
import SuccessPage from "./SuccessPage";
import { resetConfirmedForTests } from "../market/lib/confirmed-sales";
import { setRpcTransport } from "../market/lib/rpc";

function renderAt(node: React.ReactNode, { openExternal, ...s }: Partial<DemoScenario> & { path: string; pattern?: string; openExternal?: (url: string) => void }) {
  const demo = createDemo({ session: "web3", ...s });
  if (openExternal) demo.services.openExternal = openExternal;
  const shell = (host: ShopWalletHost) => (
    <DemoShell demo={{ ...demo, host }} path={s.path} routes={{ "/shop/items": <p>ITEMS PAGE</p> }}>
      {node}
    </DemoShell>
  );
  const view = render(shell(demo.host));
  /** The page as it is, with another account signed in. */
  const signInAs = (account: string) => view.rerender(shell({ ...demo.host, identity: demoIdentity(account) }));
  return { ...demo, signInAs };
}

describe("the activity page", () => {
  it("signed out: asks to sign in", () => {
    renderAt(<ActivityPage />, { session: "signedOut", path: "/shop/activity" });
    expect(screen.getByTestId("activity-signed-out").textContent).toContain("Sign in to see your activity");
  });

  it("empty: says nothing happened yet", async () => {
    renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => ({ orders: [] }), sales: () => ({ data: [], total: 0 }) } });
    expect(await screen.findByTestId("activity-empty-all")).toBeTruthy();
  });

  it("error: says so and offers a retry", async () => {
    renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { userPurchases: () => ({ status: 500, body: { error: "down" } }), sales: () => ({ status: 500, body: { error: "down" } }) } });
    expect(await screen.findByTestId("activity-error")).toBeTruthy();
  });

  const DOWN = { status: 500, body: { error: "down" } };
  const SOLD = { id: "s1", buyer: BOOK.buyer, seller: BOOK.reseller, contractAddress: BOOK.collection, tokenId: "42", itemId: null, price: "2300000000000000000", timestamp: 9, txHash: "0xs1", chainId: 137 };
  const ORDER = { id: "o", credits: 100, usdCents: 1199, status: "credited", createdAt: 4 };

  it("sales that can't be read are an error with a retry, never an empty list", async () => {
    let down = true;
    renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { sales: ({ query }) => (!query.get("seller") ? { data: [], total: 0 } : down ? DOWN : { data: [SOLD], total: 1 }) } });
    fireEvent.click(screen.getByTestId("activity-filter-sales"));
    const error = await screen.findByTestId("activity-error");
    expect(screen.queryByTestId("activity-empty-sales")).toBeNull();
    down = false;
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("activity-sale")).toBeInTheDocument();
    expect(screen.queryByTestId("activity-error")).toBeNull();
  });

  it("names who bought and who sold by their profile, and tells an unclaimed name by the end of the address", async () => {
    const names: Record<string, object> = {
      [BOOK.buyer.toLowerCase()]: { name: "Ada", hasClaimedName: true },
      [BOOK.reseller.toLowerCase()]: { name: "Ada", hasClaimedName: false },
    };
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (async (url: string, init?: RequestInit) => {
      if (!String(url).includes("/profiles")) return real(url, init);
      const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
      return new Response(JSON.stringify(ids.filter((id) => names[id]).map((id) => ({ avatars: [{ ethAddress: id, userId: id, avatar: {}, ...names[id] }] }))));
    }) as typeof fetch);
    onTestFinished(() => {
      vi.unstubAllGlobals();
      localStorage.clear();
      invalidateShopQueries();
    });
    const bought = { ...SOLD, id: "s2", txHash: "0xs2" };
    renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => ({ orders: [] }), sales: ({ query }) => ({ data: [query.get("seller") ? SOLD : bought], total: 1 }) } });
    await waitFor(() => expect(screen.getByTestId("activity-sale")).toHaveTextContent(/Sold to Ada(?!#)/));
    await waitFor(() => expect(screen.getByTestId("activity-mana-purchase")).toHaveTextContent(`Bought from Ada#${BOOK.reseller.slice(-4)}`));
  });

  it("a purchases read that fails leaves the others in place, says some are missing and reads only that one again", async () => {
    let down = true;
    const reads: string[] = [];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: () => (reads.push("purchases"), { purchases: [], total: 0 }),
        userCreditOrders: () => (reads.push("orders"), { orders: [ORDER] }),
        sales: ({ query }) => (reads.push(query.get("seller") ? "sales" : "bought"), !query.get("seller") && down ? DOWN : { data: [], total: 0 }),
      },
    });
    fireEvent.click(screen.getByTestId("activity-filter-purchases"));
    const partial = await screen.findByTestId("activity-partial");
    expect(partial).toHaveTextContent("some of it may be missing here");
    expect(screen.getByTestId("credit-order")).toBeInTheDocument();
    down = false;
    reads.length = 0;
    fireEvent.click(within(partial).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("activity-partial")).toBeNull());
    expect(reads).toEqual(["bought"]);
  });

  describe("with more purchases than one page, and the next one failing", () => {
    const bought = (n: number) => ({ id: `p${n}`, status: "SETTLED", usdCents: 100, credits: 10, createdAt: n * 86_400_000, settledTxHash: `0x${n}`, contractAddress: BOOK.collection, itemId: "7" });
    /** The activity after its "Load more" failed; `up` lets the next page through. */
    async function failedNextPage() {
      const offsets: number[] = [];
      let down = true;
      renderAt(<ActivityPage />, {
        path: "/shop/activity",
        handlers: {
          userPurchases: ({ query }) => {
            const offset = Number(query.get("offset") ?? 0);
            offsets.push(offset);
            return offset > 0 && down ? DOWN : { purchases: offset > 0 ? [bought(1)] : [bought(3), bought(2)], total: 3 };
          },
          userCreditOrders: () => ({ orders: [] }),
          sales: ({ query }) => (query.get("seller") ? { data: [SOLD], total: 1 } : { data: [], total: 0 }),
          items: () => ({ data: [{ name: "Rainbow Hat", thumbnail: "" }] }),
        },
      });
      fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
      const partial = await screen.findByTestId("activity-partial");
      return { offsets, partial, up: () => void (down = false) };
    }

    it("Try again asks for that page, not for all of them", async () => {
      const { offsets, partial, up } = await failedNextPage();
      // The order read last waits for that page.
      expect(screen.getAllByTestId("purchase-order")).toHaveLength(1);
      // One control for the same page: the notice's, until it loads.
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      up();
      fireEvent.click(within(partial).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getAllByTestId("purchase-order")).toHaveLength(3));
      expect(offsets).toEqual([0, 2, 2]);
      expect(screen.queryByTestId("activity-partial")).toBeNull();
    });

    it("Sales shows neither the purchases' notice nor their Load more", async () => {
      await failedNextPage();
      fireEvent.click(screen.getByTestId("activity-filter-sales"));
      expect(await screen.findByTestId("activity-sale")).toBeInTheDocument();
      expect(screen.queryByTestId("purchase-order")).toBeNull();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      expect(screen.queryByTestId("activity-partial")).toBeNull();
    });
  });

  describe("with more sales than one page", () => {
    const DAY_MS = 86_400_000;
    const row = (id: string, day: number) => ({ ...SOLD, id, txHash: `0x${id}`, timestamp: day * DAY_MS });
    /** The sales route over these rows, newest first, with the `skip` of each read by side. */
    function salesRoute(rows: { seller?: ReturnType<typeof row>[]; buyer?: ReturnType<typeof row>[] }) {
      const reads: string[] = [];
      const sales = ({ query }: { query: URLSearchParams }) => {
        const side = query.get("seller") ? "seller" : "buyer";
        const skip = Number(query.get("skip") ?? 0);
        reads.push(`${side} ${skip}`);
        const all = rows[side] ?? [];
        return { data: all.slice(skip, skip + Number(query.get("first"))), total: all.length };
      };
      return { reads, sales };
    }
    const nothing = { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => ({ orders: [] }), nfts: () => ({ data: [] }) };
    // By text: a query by role reads every card's styles, which takes seconds on a list this long.
    const loadMore = async () => fireEvent.click(await screen.findByText("Load more"));
    const cards = () => [...document.querySelectorAll("article")];

    it("Sales reads on from where the first page ended", async () => {
      const { reads, sales } = salesRoute({ seller: Array.from({ length: 30 }, (_, i) => row(`s${i}`, 100 - i)) });
      renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { ...nothing, sales } });
      fireEvent.click(screen.getByTestId("activity-filter-sales"));
      await waitFor(() => expect(screen.getAllByTestId("activity-sale")).toHaveLength(24));
      await loadMore();
      await waitFor(() => expect(screen.getAllByTestId("activity-sale")).toHaveLength(30));
      expect(reads.filter((read) => read.startsWith("seller"))).toEqual(["seller 0", "seller 24"]);
      expect(screen.queryByText("Load more")).toBeNull();
    });

    it("All keeps an older purchase back until the sales are read down to it, and adds rows only below", async () => {
      const { sales } = salesRoute({ seller: Array.from({ length: 30 }, (_, i) => row(`s${i}`, 100 - i)), buyer: [row("recent", 90.5), row("old", 74.5)] });
      renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { ...nothing, sales } });
      await waitFor(() => expect(screen.getAllByTestId("activity-sale")).toHaveLength(24));
      expect(screen.getAllByTestId("activity-mana-purchase")).toHaveLength(1);
      const before = cards();
      await loadMore();
      await waitFor(() => expect(screen.getAllByTestId("activity-sale")).toHaveLength(30));
      expect(screen.getAllByTestId("activity-mana-purchase")).toHaveLength(2);
      expect(before).toHaveLength(25);
      cards().slice(0, 25).forEach((card, i) => expect(card).toBe(before[i]));
    });

    it("one Load more reads the next page of each list that has more, and only of those", async () => {
      const { reads, sales } = salesRoute({ seller: Array.from({ length: 30 }, (_, i) => row(`s${i}`, 100 - i)), buyer: Array.from({ length: 26 }, (_, i) => row(`b${i}`, 100 - i)) });
      const purchases = vi.fn(() => ({ purchases: [], total: 0 }));
      renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { ...nothing, userPurchases: purchases, sales } });
      // Both pages end on one day: the sale of that day waits for the purchases that may come before it.
      await waitFor(() => expect(cards()).toHaveLength(47));
      reads.length = 0;
      purchases.mockClear();
      await loadMore();
      await waitFor(() => expect(cards()).toHaveLength(56));
      expect(reads.sort()).toEqual(["buyer 24", "seller 24"]);
      expect(purchases).not.toHaveBeenCalled();
    });

    it("a next page of sales that fails keeps the ones read, says some are missing, and Try again asks for that page", async () => {
      const { reads, sales } = salesRoute({ seller: Array.from({ length: 30 }, (_, i) => row(`s${i}`, 100 - i)) });
      let down = true;
      renderAt(<ActivityPage />, {
        path: "/shop/activity",
        handlers: { ...nothing, sales: (request) => (down && request.query.get("skip") === "24" ? DOWN : sales(request)) },
      });
      await loadMore();
      const partial = await screen.findByTestId("activity-partial");
      expect(screen.getAllByTestId("activity-sale")).toHaveLength(24);
      expect(screen.queryByText("Load more")).toBeNull();
      down = false;
      fireEvent.click(within(partial).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getAllByTestId("activity-sale")).toHaveLength(30));
      expect(reads.filter((read) => read.startsWith("seller"))).toEqual(["seller 0", "seller 24"]);
    });
  });

  it("reads on, rather than say nothing happened, while the first page holds only purchases it leaves out", async () => {
    // Checkouts opened and closed: the feed leaves them out, and they are newer than the sale.
    const closed = Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, status: "EXPIRED", usdCents: 100, credits: 10, createdAt: 1_000 - i, contractAddress: BOOK.collection, itemId: "7" }));
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: ({ query }) => ({ purchases: closed.slice(Number(query.get("offset") ?? 0)).slice(0, Number(query.get("limit"))), total: closed.length }),
        userCreditOrders: () => ({ orders: [] }),
        sales: ({ query }) => (query.get("seller") ? { data: [SOLD], total: 1 } : { data: [], total: 0 }),
        nfts: () => ({ data: [] }),
      },
    });
    expect(await screen.findByTestId("activity-sale")).toBeInTheDocument();
    expect(screen.queryByTestId("activity-empty-all")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("Load more reads the credit packs past the first fifty", async () => {
    const orders = Array.from({ length: 60 }, (_, i) => ({ id: `o${i}`, provider: "stripe", status: "credited", credits: 40, usdCents: 599, createdAt: (100 - i) * 86_400_000, packId: "p" }));
    const offsets: string[] = [];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: () => ({ purchases: [], total: 0 }),
        userCreditOrders: ({ query }) => {
          const offset = Number(query.get("offset") ?? 0);
          offsets.push(`${offset}`);
          return { orders: orders.slice(offset, offset + Number(query.get("limit"))), total: orders.length };
        },
        sales: () => ({ data: [], total: 0 }),
      },
    });
    const cards = () => document.querySelectorAll("article").length;
    await waitFor(() => expect(cards()).toBe(50));
    fireEvent.click(screen.getByText("Load more"));
    await waitFor(() => expect(cards()).toBe(60));
    expect(offsets).toEqual(["0", "50"]);
    expect(screen.queryByText("Load more")).toBeNull();
  });

  it("Load more reads on past a page that holds only purchases it leaves out", async () => {
    const line = (id: string, i: number, status: string) => ({ id, status, usdCents: 100, credits: 10, createdAt: (100 - i) * 86_400_000, txHash: status === "SETTLED" ? `0x${id}` : null, contractAddress: BOOK.collection, itemId: "7" });
    const lines = [
      ...Array.from({ length: 24 }, (_, i) => line(`a${i}`, i, "SETTLED")),
      ...Array.from({ length: 30 }, (_, i) => line(`closed${i}`, 24 + i / 100, "EXPIRED")),
      line("last", 40, "SETTLED"),
    ];
    const offsets: number[] = [];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: ({ query }) => {
          const offset = Number(query.get("offset") ?? 0);
          offsets.push(offset);
          return { purchases: lines.slice(offset, offset + Number(query.get("limit"))), total: lines.length };
        },
        userCreditOrders: () => ({ orders: [] }),
        sales: () => ({ data: [], total: 0 }),
        items: () => ({ data: [] }),
        nfts: () => ({ data: [] }),
      },
    });
    const orders = () => document.querySelectorAll("article").length;
    // The order read last waits for the next page, which may have more of its lines.
    await waitFor(() => expect(orders()).toBe(23));
    fireEvent.click(screen.getByText("Load more"));
    await waitFor(() => expect(orders()).toBe(24));
    fireEvent.click(screen.getByText("Load more"));
    await waitFor(() => expect(orders()).toBe(25));
    expect(offsets).toEqual([0, 24, 48]);
  });

  it("names a line by the item it carries, and asks for the trade only when it carries none", async () => {
    const trades = vi.fn(() => ({ ok: true, data: { id: "t2", sent: [{ assetType: 3, contractAddress: BOOK.collection, tokenId: "42" }] } }));
    const line = { status: "SETTLED", usdCents: 100, credits: 10 };
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: () => ({
          purchases: [
            { ...line, id: "p1", createdAt: 9 * 86_400_000, txHash: "0x1", tradeId: "t1", contractAddress: BOOK.collection, itemId: "7" },
            { ...line, id: "p2", createdAt: 5 * 86_400_000, txHash: "0x2", tradeId: "t2", contractAddress: null, itemId: null },
          ],
          total: 2,
        }),
        userCreditOrders: () => ({ orders: [] }),
        sales: () => ({ data: [], total: 0 }),
        items: () => ({ data: [{ name: "Rainbow Hat", thumbnail: "" }] }),
        nfts: () => ({ data: [{ nft: { name: "Vintage Jacket", image: "" } }] }),
        trade: trades,
      },
    });
    const hat = await screen.findByText("Rainbow Hat");
    expect(hat.closest("a")).toHaveAttribute("href", `/shop/item/${BOOK.collection}/7`);
    expect((await screen.findByText("Vintage Jacket")).closest("a")).toHaveAttribute("href", `/shop/token/${BOOK.collection}/42`);
    expect(trades).toHaveBeenCalledTimes(1);
  });

  it("Credits purchases that can't be read are an error too, when there is nothing else to show", async () => {
    renderAt(<ActivityPage />, { path: "/shop/activity", handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => DOWN, sales: () => ({ data: [], total: 0 }) } });
    expect(await screen.findByTestId("activity-error")).toBeInTheDocument();
    expect(screen.queryByTestId("activity-empty-all")).toBeNull();
  });

  it("an empty list that can't be read again is an error with a retry, which repeats only that read", async () => {
    let orders: unknown = { orders: [] };
    const reads: string[] = [];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: () => (reads.push("purchases"), { purchases: [], total: 0 }),
        userCreditOrders: () => (reads.push("orders"), orders),
        sales: ({ query }) => (reads.push(query.get("seller") ? "sales" : "bought"), { data: [], total: 0 }),
      },
    });
    await screen.findByTestId("activity-empty-all");
    orders = DOWN;
    fireEvent.click(screen.getByTestId("activity-filter-sales"));
    await screen.findByTestId("activity-empty-sales");
    fireEvent.click(screen.getByTestId("activity-filter-purchases"));
    const error = await screen.findByTestId("activity-error");
    expect(screen.queryByTestId("activity-empty-purchases")).toBeNull();
    orders = { orders: [ORDER] };
    await waitFor(() => expect(within(error).getByRole("button", { name: "Try again" })).not.toHaveAttribute("aria-disabled"));
    reads.length = 0;
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("credit-order")).toBeInTheDocument();
    expect(reads).toEqual(["orders"]);
  });

  it("keeps quiet when rows it already has can't be read again: none is missing", async () => {
    let down = false;
    const reads: string[] = [];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => (reads.push("orders"), down ? DOWN : { orders: [ORDER] }), sales: () => ({ data: [], total: 0 }) },
    });
    const order = await screen.findByTestId("credit-order");
    expect(order).toHaveTextContent("Credit purchase");
    expect(order).toHaveTextContent("100 Credits");
    expect(order).not.toHaveTextContent("$");
    down = true;
    // Back on the tab, its reads go out again.
    fireEvent.click(screen.getByTestId("activity-filter-sales"));
    fireEvent.click(screen.getByTestId("activity-filter-purchases"));
    await waitFor(() => expect(reads).toHaveLength(2));
    await act(async () => {});
    expect(screen.getByTestId("credit-order")).toBeInTheDocument();
    expect(screen.queryByTestId("activity-partial")).toBeNull();
  });

  it("orders show Credits, a failed one says the Credits came back; sales show the exact MANA received and no credit figure", async () => {
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: {
        userPurchases: () => ({ purchases: [{ id: "x", status: "EXPIRED", usdCents: 115, credits: 12, createdAt: 5, submittedTxHash: "0xs", contractAddress: BOOK.collection, itemId: "7" }], total: 1 }),
        userCreditOrders: () => ({ orders: [{ id: "o", credits: 100, usdCents: 1199, status: "initiated", createdAt: 4 }] }),
        sales: ({ query }) => (query.get("seller") ? { data: [{ id: "s1", buyer: BOOK.buyer, seller: BOOK.reseller, contractAddress: BOOK.collection, tokenId: "42", itemId: null, price: "2300000000000000000", timestamp: 9, txHash: "0xs1", chainId: 137 }], total: 1 } : { data: [], total: 0 }),
        items: () => ({ data: [{ name: "Rainbow Hat", thumbnail: "" }] }),
        nfts: () => ({ data: [{ nft: { name: "Vintage Jacket", image: "" } }] }),
      },
    });
    const order = await screen.findByTestId("purchase-order");
    expect(order.textContent).toContain("Failed");
    expect(order.textContent).toContain("The Credits it reserved are back in your balance.");
    const soldCard = screen.getByTestId("activity-sale");
    expect(soldCard.textContent).toMatch(/\+\s*2\.3\s*MANA/);
    expect(soldCard.textContent).not.toMatch(/credit/i);
    await within(soldCard).findByText("Vintage Jacket");
    expect(within(screen.getByTestId("credit-order")).getByRole("button", { name: "Continue" })).toBeTruthy();
  });

  it("lists every order that moved money or tried to, and counts only the paid ones as income", async () => {
    const order = (status: string, createdAt: number) => ({ id: status, provider: "stripe", status, credits: 100, usdCents: 1199, createdAt, packId: "p" });
    const statuses = ["credited", "processing", "initiated", "reversed", "partially_reversed", "failed", "abandoned"];
    renderAt(<ActivityPage />, {
      path: "/shop/activity",
      handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => ({ orders: statuses.map((status, i) => order(status, 9 - i)), total: 7 }), sales: () => ({ data: [], total: 0 }) },
    });
    await screen.findAllByTestId("credit-order");
    const rows = screen.getAllByTestId("credit-order").map((row) => [row.querySelector("[data-status]")?.textContent, row.querySelector(".shop-activity__total")?.textContent]);
    expect(rows).toEqual([
      ["Completed", "+100 Credits"],
      ["Processing", "+100 Credits"],
      ["Unfinished", "100 Credits"],
      ["Reversed", "100 Credits"],
      ["Partly reversed", "100 Credits"],
      ["Failed", "100 Credits"],
    ]);
    expect(screen.getAllByRole("button", { name: "Continue" })).toHaveLength(1);
  });

  describe("the wallet's transactions", () => {
    const BOUGHT = `0x${"a".repeat(64)}`;
    const MOVED = `0x${"b".repeat(64)}`;
    const event = (type: string, id: string, network: string, txHash?: string) => ({ id: `${type}:${id}`, timestamp: 9, network, type, ...(txHash ? { txHash } : {}), contractAddress: BOOK.collection, tokenId: id, details: {} });
    /** The list's rows, each as its texts and its link. */
    async function transactions(data: object[], session?: "web2") {
      renderAt(<ActivityPage />, {
        ...(session ? { session } : {}),
        path: "/shop/activity",
        handlers: { userPurchases: () => ({ purchases: [], total: 0 }), userCreditOrders: () => ({ orders: [] }), sales: () => ({ data: [], total: 0 }), activity: () => ({ data, total: data.length }) },
      });
      const list = await screen.findByRole("region", { name: "Wallet transactions" });
      return within(list)
        .getAllByRole("listitem")
        .map((row) => [...[...row.querySelectorAll("span")].map((text) => text.textContent), ...within(row).queryAllByRole("link").map((link) => link.getAttribute("href"))]);
    }

    it("each is complete, named in words and linked on its own chain; one transaction can move two items", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => errors.mockRestore());
      const rows = await transactions([
        event("sale_buyer", "1", "MATIC", BOUGHT),
        event("sale_seller", "2", "ETHEREUM", BOUGHT),
        event("bid_placed", "3", "MATIC"),
        event("transfer_sent", "4", "MATIC", MOVED),
        event("transfer_sent", "5", "MATIC", MOVED),
        event("transfer_received", "6", "ETHEREUM", MOVED),
      ]);
      expect(rows).toEqual([
        ["Purchase", "Polygon", "Completed", `https://polygonscan.com/tx/${BOUGHT}`],
        ["Sale", "Ethereum", "Completed", `https://etherscan.io/tx/${BOUGHT}`],
        ["Transfer sent", "Polygon", "Completed", `https://polygonscan.com/tx/${MOVED}`],
        ["Transfer sent", "Polygon", "Completed", `https://polygonscan.com/tx/${MOVED}`],
        ["Transfer received", "Ethereum", "Completed", `https://etherscan.io/tx/${MOVED}`],
      ]);
      expect(errors.mock.calls.join()).not.toContain("same key");
    });

    it("name no network and link nowhere for a managed wallet", async () => {
      expect(await transactions([event("sale_buyer", "1", "MATIC", BOUGHT)], "web2")).toEqual([["Purchase", "", "Completed"]]);
    });

    it("on a deployment of the test networks, are theirs", async () => {
      (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: 80002 };
      onTestFinished(() => void delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__);
      expect(await transactions([event("sale_buyer", "1", "MATIC", BOUGHT), event("sale_seller", "2", "ETHEREUM", MOVED)])).toEqual([
        ["Purchase", "Polygon Amoy", "Completed", `https://amoy.polygonscan.com/tx/${BOUGHT}`],
        ["Sale", "Sepolia", "Completed", `https://sepolia.etherscan.io/tx/${MOVED}`],
      ]);
    });
  });

  describe("continuing a Credit purchase nobody paid", () => {
    /** Continue pressed on that order, up to the hand-off to Stripe. */
    async function continueOrder() {
      const openExternal = vi.fn();
      renderAt(<ActivityPage />, {
        path: "/shop/activity",
        openExternal,
        handlers: {
          userPurchases: () => ({ purchases: [], total: 0 }),
          userCreditOrders: () => ({ orders: [{ id: "o-1", credits: 100, usdCents: 1199, status: "initiated", createdAt: 4 }], total: 1 }),
          resumePackOrder: () => ({ url: "https://checkout.stripe.com/c/pay/again" }),
          sales: () => ({ data: [], total: 0 }),
        },
      });
      const order = await screen.findByTestId("credit-order");
      expect(order).toHaveTextContent("Unfinished");
      await act(async () => fireEvent.click(within(order).getByRole("button", { name: "Continue" })));
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/again"));
    }
    afterEach(() => sessionStorage.clear());

    it.each([
      ["processing", "Your payment is still being processed: there is no need to pay again.", "initiated", "Unfinished"],
      ["abandoned", "This checkout expired.", "abandoned", "Unfinished"],
      ["failed", "This payment didn't go through.", "initiated", "Unfinished"],
      ["failed", null, "failed", "Failed"],
      ["credited", "Already paid: the Credits are on the way.", "processing", "Processing"],
      ["credited", null, "credited", "Completed"],
      ["processing", null, "credited", "Completed"],
      ["credited", null, "reversed", "Reversed"],
      ["credited", null, "partially_reversed", "Partly reversed"],
      ["unavailable", "Couldn't reopen it right now.", "initiated", "Unfinished"],
      ["unavailable", null, "processing", "Processing"],
    ])("answered %s, opens no page and says %s of an order now %s", async (status, text, now, pill) => {
      const openExternal = vi.fn();
      let listed = "initiated";
      const reads = vi.fn(() => ({ orders: [{ id: "o-1", provider: "stripe", credits: 100, usdCents: 1199, status: listed, createdAt: 4, packId: "p" }], total: 1 }));
      renderAt(<ActivityPage />, {
        path: "/shop/activity",
        openExternal,
        handlers: {
          userPurchases: () => ({ purchases: [], total: 0 }),
          userCreditOrders: reads,
          resumePackOrder: () => {
            listed = now;
            if (status === "unavailable") return { status: 502, body: { error: "stripe" } };
            return { status: 409, body: { ok: false, error: "order is no longer payable", status } };
          },
          sales: () => ({ data: [], total: 0 }),
        },
      });
      const row = await screen.findByTestId("credit-order");
      await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Continue" })));
      if (status !== "abandoned") await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      const card = () => screen.getByTestId("credit-order");
      await waitFor(() => expect(within(card()).queryByRole("status")?.textContent ?? null).toBe(text));
      expect(card()).toHaveTextContent(pill);
      expect(within(card()).queryAllByRole("button")).toHaveLength(now === "initiated" && status !== "abandoned" ? 1 : 0);
      expect(reads).toHaveBeenCalledTimes(status === "abandoned" ? 1 : 2);
      expect(openExternal).not.toHaveBeenCalled();
    });

    it("the browser's Back from Stripe finds it ready to press again", async () => {
      await continueOrder();
      const button = () => within(screen.getByTestId("credit-order")).getByRole("button");
      // The page is still there while the checkout opens.
      await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false })));
      expect(button()).toBeDisabled();
      expect(button()).toHaveTextContent("Opening…");
      await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      expect(button()).toBeEnabled();
      expect(button()).toHaveTextContent("Continue");
    });

    it("finishes nothing another top-up left: crediting it doesn't send the buyer to pay the cart", async () => {
      stashTopUpReturn("/shop/cart");
      await continueOrder();
      expect(takeTopUpReturn()).toBeNull();
    });

    it("the cart's own: the way back stays, and the cart waits for a press", async () => {
      stashCartTopUp({ cart: "a x1", account: BOOK.buyer });
      bindTopUpReturn("o-1");
      await continueOrder();
      expect(takePressedCart(BOOK.buyer)).toBeNull();
      expect(takeTopUpReturn(Date.now(), "o-1")).toMatchObject({ path: "/shop/cart", confirmAgain: true });
    });

    it("Buy now's own: the way back to the item stays, with what the buyer confirmed", async () => {
      const attempt = stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
      bindBuyNowTopUp(attempt, "o-1");
      await continueOrder();
      expect(takeTopUpReturn(Date.now(), "o-1")?.path).toBe("/shop/item/0xc0/7?buy=resume");
      expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).not.toBeNull();
    });

    describe("with two of them", () => {
      const stripe = (id: string) => `https://checkout.stripe.com/c/pay/${id}`;
      /** Reads the orders again, as a purchase settled elsewhere on the page does. */
      function ReadAgain() {
        const qc = useQueryClient();
        return <button onClick={() => void qc.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.creditOrders] })}>Read again</button>;
      }
      /** Both orders, each Continue answered when the test says so. */
      async function twoOrders() {
        const openExternal = vi.fn();
        const answers: Record<string, (answer: unknown) => void> = {};
        /** What the server says of each from now on; one with no status is listed no more. */
        const status: Record<"o-a" | "o-b", string | undefined> = { "o-a": "initiated", "o-b": "initiated" };
        /** What the next read of them waits for, which may answer in its place. */
        let listing: Promise<unknown> | undefined;
        const listOrders = vi.fn(async () => {
          const held = await listing;
          const orders = [
            { id: "o-b", credits: 260, usdCents: 2999, status: status["o-b"], createdAt: 5 },
            { id: "o-a", credits: 100, usdCents: 1199, status: status["o-a"], createdAt: 4 },
          ].filter((order) => order.status);
          return held ?? { orders, total: orders.length };
        });
        const { signInAs } = renderAt(
          <>
            <Link to="/shop/items">Leave</Link>
            <Link to="/shop/activity?section=listings">Listings</Link>
            <Link to="/shop/activity">Activity</Link>
            <ReadAgain />
            <ActivityPage />
          </>,
          {
            path: "/shop/activity",
            openExternal,
            handlers: {
              userPurchases: () => ({ purchases: [], total: 0 }),
              userCreditOrders: listOrders,
              resumePackOrder: ({ params }) => new Promise((resolve) => (answers[params.orderId!] = resolve)),
              sales: () => ({ data: [], total: 0 }),
            },
          },
        );
        expect(await screen.findAllByTestId("credit-order")).toHaveLength(2);
        const card = (id: "o-a" | "o-b") => screen.getAllByTestId("credit-order")[id === "o-b" ? 0 : 1]!;
        return {
          openExternal,
          listOrders,
          signInAs,
          status,
          card,
          /** Holds the orders' next reads until released, as they are by then or with `answer`. */
          holdList() {
            let release!: (answer?: unknown) => void;
            listing = new Promise((resolve) => (release = resolve));
            return async (answer?: unknown) => {
              await act(async () => release(answer));
              await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
            };
          },
          async press(id: "o-a" | "o-b") {
            delete answers[id];
            await act(async () => fireEvent.click(within(card(id)).getByRole("button", { name: "Continue" })));
            await waitFor(() => expect(answers[id]).toBeDefined());
          },
          async answer(id: "o-a" | "o-b", answer: unknown = { url: stripe(id) }) {
            await act(async () => answers[id]!(answer));
            // The answer's own steps, all of them: what must not happen would have by now.
            await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
          },
        };
      }
      /** Buy now's top-up left order b behind: its way back to the item. */
      function leaveB() {
        const attempt = stashBuyNowTopUp({ path: "/shop/item/0xc0/7", account: BOOK.buyer, lineId: "line-7", credits: 12 });
        bindBuyNowTopUp(attempt, "o-b");
      }
      const backOfB = () => takeTopUpReturn(Date.now(), "o-b")?.path;
      const ITEM = "/shop/item/0xc0/7?buy=resume";

      it("one that doesn't open takes nobody's way back: the other still returns to its item", async () => {
        leaveB();
        const page = await twoOrders();
        await page.press("o-a");
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        expect(page.card("o-a")).toHaveTextContent("Couldn't reopen it right now.");
        await page.press("o-b");
        await page.answer("o-b");
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-b")]]);
        expect(backOfB()).toBe(ITEM);
      });

      it("one that expired after the other was pressed leaves the list", async () => {
        const page = await twoOrders();
        await page.press("o-a");
        await page.press("o-b");
        page.status["o-a"] = "abandoned";
        await page.answer("o-a", { status: 409, body: { error: "order is no longer payable", status: "abandoned" } });
        await waitFor(() => expect(screen.getAllByTestId("credit-order")).toHaveLength(1));
        expect(page.card("o-b")).toHaveTextContent("Opening…");
      });

      it.each<[string, (page: Awaited<ReturnType<typeof twoOrders>>) => unknown]>([
        ["the other is pressed", (page) => page.press("o-b")],
        [
          "the buyer leaves the list and comes back",
          async () => {
            await act(async () => fireEvent.click(screen.getByRole("link", { name: "Listings" })));
            await act(async () => fireEvent.click(screen.getByRole("link", { name: "Activity" })));
          },
        ],
      ])("one that expired stays, with no Continue, until %s", async (_, next) => {
        const page = await twoOrders();
        await page.press("o-a");
        page.status["o-a"] = "abandoned";
        await page.answer("o-a", { status: 409, body: { error: "order is no longer payable", status: "abandoned" } });
        expect(page.card("o-a")).toHaveTextContent("This checkout expired.");
        expect(within(page.card("o-a")).queryByRole("button")).toBeNull();
        await next(page);
        await waitFor(() => expect(screen.getAllByTestId("credit-order")).toHaveLength(1));
        expect(page.card("o-b")).toHaveTextContent("260");
      });

      it("one that opens drops the other's way back", async () => {
        leaveB();
        const page = await twoOrders();
        await page.press("o-a");
        await page.answer("o-a");
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-a")]]);
        expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
        expect(backOfB()).toBeUndefined();
      });

      it("once one opens, no other can be pressed until the browser's Back", async () => {
        const page = await twoOrders();
        await page.press("o-a");
        await page.answer("o-a");
        expect(within(page.card("o-a")).getByRole("button", { name: "Opening…" })).toBeDisabled();
        expect(within(page.card("o-a")).queryByRole("status")).toBeNull();
        expect(within(page.card("o-b")).getByRole("button", { name: "Continue" })).toBeDisabled();
        await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
        for (const id of ["o-a", "o-b"] as const) expect(within(page.card(id)).getByRole("button", { name: "Continue" })).toBeEnabled();
      });

      it("one overtaken by another says nothing when it turns out to be paid, but the orders are read again", async () => {
        const page = await twoOrders();
        await page.press("o-a");
        await page.press("o-b");
        const reads = page.listOrders.mock.calls.length;
        await page.answer("o-a", { status: 409, body: { status: "credited" } });
        await waitFor(() => expect(page.listOrders.mock.calls.length).toBeGreaterThan(reads));
        expect(page.card("o-a")).not.toHaveTextContent("Already paid");
        expect(within(page.card("o-b")).getByRole("button", { name: "Opening…" })).toBeDisabled();
      });

      it.each([
        ["paid", "credited"],
        ["paid and on its way", "crediting"],
        ["being processed", "processing"],
        ["gone", undefined],
      ])("a late link opens nothing once the orders were read again with it %s, and no way back is dropped", async (_, status) => {
        // A third purchase's way back, which only a checkout that opens may drop.
        stashTopUpReturn("/shop/cart");
        const page = await twoOrders();
        await page.press("o-a");
        await page.press("o-b");
        page.status["o-b"] = status;
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        await waitFor(() => expect(screen.getAllByTestId("resume-order")).toHaveLength(1));
        await page.answer("o-b");
        expect(page.openExternal).not.toHaveBeenCalled();
        expect(takeTopUpReturn()?.path).toBe("/shop/cart");
        expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
        // Unpaid again by the next read, it can be continued: nothing was left waiting on it.
        page.status["o-b"] = "initiated";
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Read again" })));
        await waitFor(() => expect(screen.getAllByTestId("resume-order")).toHaveLength(2));
        for (const id of ["o-a", "o-b"] as const) expect(within(page.card(id)).getByRole("button", { name: "Continue" })).toBeEnabled();
      });

      it.each([
        ["paid", "credited", []],
        ["still unpaid", "initiated", [[stripe("o-b")]]],
      ])("a link that comes while the orders are read again waits for them: %s", async (_, status, opened) => {
        const page = await twoOrders();
        const release = page.holdList();
        await page.press("o-a");
        await page.press("o-b");
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        page.status["o-b"] = status;
        await page.answer("o-b");
        expect(page.openExternal).not.toHaveBeenCalled();
        await release();
        await waitFor(() => expect(screen.queryAllByRole("button", { name: "Continue" })).toHaveLength(1));
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(page.openExternal.mock.calls).toEqual(opened);
      });

      it("a link that waits for the orders waits too for a read that takes the place of the one under way", async () => {
        const page = await twoOrders();
        const readAgain = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Read again" })));
        page.holdList();
        await readAgain();
        await page.press("o-b");
        await page.answer("o-b");
        const release = page.holdList();
        await readAgain();
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(page.openExternal).not.toHaveBeenCalled();
        page.status["o-b"] = "credited";
        await release();
        await waitFor(() => expect(screen.getAllByTestId("resume-order")).toHaveLength(1));
        expect(page.openExternal).not.toHaveBeenCalled();
      });

      it("a link that waits for the orders gives way to another Continue pressed meanwhile", async () => {
        leaveB();
        const page = await twoOrders();
        const release = page.holdList();
        await page.press("o-a");
        await page.press("o-b");
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        await page.answer("o-b");
        await page.press("o-a");
        await release();
        expect(page.openExternal).not.toHaveBeenCalled();
        expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).not.toBeNull();
        await page.answer("o-a");
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-a")]]);
      });

      it("a link that waits for orders that can't be read opens, as they were last read", async () => {
        const page = await twoOrders();
        const release = page.holdList();
        await page.press("o-a");
        await page.press("o-b");
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        await page.answer("o-b");
        expect(page.openExternal).not.toHaveBeenCalled();
        await release({ status: 502, body: { error: "database" } });
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-b")]]);
      });

      it("a link never waits for good: orders that don't answer leave it to them as last read", async () => {
        const page = await twoOrders();
        page.holdList();
        await page.press("o-a");
        await page.press("o-b");
        await page.answer("o-a", { status: 502, body: { error: "stripe" } });
        vi.useFakeTimers({ shouldAdvanceTime: true });
        onTestFinished(() => void vi.useRealTimers());
        await page.answer("o-b");
        await act(async () => void (await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1_000)));
        expect(page.openExternal).not.toHaveBeenCalled();
        await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-b")]]);
      });

      it("a link that waits for the orders opens nothing once the browser's Back ended its press", async () => {
        leaveB();
        const page = await twoOrders();
        const release = page.holdList();
        await page.press("o-b");
        await page.press("o-a");
        await page.answer("o-b", { status: 502, body: { error: "stripe" } });
        await page.answer("o-a");
        await act(async () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
        await release();
        await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
        expect(page.openExternal).not.toHaveBeenCalled();
        expect(backOfB()).toBe(ITEM);
        for (const id of ["o-a", "o-b"] as const) expect(within(page.card(id)).getByRole("button", { name: "Continue" })).toBeEnabled();
      });

      it("only a Stripe page opens", async () => {
        leaveB();
        const page = await twoOrders();
        for (const url of ["https://example.com/pay", "https://checkout.stripe.com.example.com/pay", "http://checkout.stripe.com/pay"]) {
          await page.press("o-a");
          await page.answer("o-a", { url });
          expect(page.card("o-a")).toHaveTextContent("Couldn't reopen it right now.");
        }
        expect(page.openExternal).not.toHaveBeenCalled();
        expect(backOfB()).toBe(ITEM);
      });

      it.each([
        ["first", ["o-b", "o-a"]],
        ["last", ["o-a", "o-b"]],
      ] as const)("the last one pressed opens, answered %s", async (_, order) => {
        leaveB();
        const page = await twoOrders();
        await page.press("o-a");
        await page.press("o-b");
        // The first one waits no longer: it can be pressed again.
        expect(within(page.card("o-a")).getByRole("button", { name: "Continue" })).toBeEnabled();
        expect(within(page.card("o-b")).getByRole("button", { name: "Opening…" })).toBeDisabled();
        for (const id of order) await page.answer(id);
        expect(page.openExternal.mock.calls).toEqual([[stripe("o-b")]]);
        expect(backOfB()).toBe(ITEM);
      });

      it.each<[string, (page: Awaited<ReturnType<typeof twoOrders>>) => unknown]>([
        ["leaving Activity", () => fireEvent.click(screen.getByRole("link", { name: "Leave" }))],
        ["opening the listings", () => fireEvent.click(screen.getByRole("link", { name: "Listings" }))],
        ["signing in with another account", (page) => page.signInAs("0x00000000000000000000000000000000000000c4")],
        ["the browser's Back to it", () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))],
      ])("an answer after %s opens nothing and drops nothing", async (_, leave) => {
        leaveB();
        const page = await twoOrders();
        await page.press("o-a");
        await act(async () => void leave(page));
        await page.answer("o-a");
        expect(page.openExternal).not.toHaveBeenCalled();
        expect(backOfB()).toBe(ITEM);
      });
    });
  });
});

const RECEIPT: SuccessNavState = {
  items: [
    { name: "Rainbow Hat", quantity: 2, method: "credits" },
    { name: "Vintage Jacket", quantity: 1, method: "mana" },
  ],
  txs: [
    { hash: `0x${"a".repeat(64)}`, chainId: 137, method: "credits" },
    { hash: `0x${"b".repeat(64)}`, chainId: 137, method: "mana" },
  ],
  settled: true,
  creditsAdded: 100,
};

describe("the success page (receipt)", () => {
  it("no receipt (a stale link): back to the catalogue", async () => {
    sessionStorage.clear();
    renderAt(<SuccessPage />, { path: "/shop/success", handlers: {} });
    expect(await screen.findByText("ITEMS PAGE")).toBeTruthy();
  });

  it.each(["ethereum", "polygon", undefined] as const)("marks the MANA paid with its network (%s), and none when the stored receipt doesn't say", async (manaNetwork) => {
    saveReceipt({ ...RECEIPT, items: [{ name: "Vintage Jacket", quantity: 1, method: "mana", manaNetwork }] });
    renderAt(<SuccessPage />, { path: "/shop/success" });
    await act(async () => {});
    const paid = screen.getByText(/^Paid with/);
    expect(paid).toHaveTextContent(/^Paid with MANA$/);
    expect([...paid.querySelectorAll("[data-network]")].map((mark) => mark.getAttribute("data-network"))).toEqual(manaNetwork ? [manaNetwork] : []);
  });

  it("settled, from the stored receipt after a reload: what was bought, how it was paid, each transaction linked for a self-custody wallet", async () => {
    saveReceipt(RECEIPT);
    renderAt(<SuccessPage />, { path: "/shop/success" });
    await act(async () => {});
    const done = screen.getByTestId("success-done");
    expect(done.textContent).toContain("Rainbow Hat × 2");
    expect(done.textContent).toContain("Paid with Credits");
    expect(done.textContent).toContain("Paid with MANA");
    expect(screen.getByTestId("success-credits").textContent).toContain("100 Credits Added to your account");
    expect(within(done).getAllByRole("link", { name: /Receipt|View receipt/ }).map((a) => a.getAttribute("href"))).toEqual([
      `https://polygonscan.com/tx/0x${"a".repeat(64)}`,
      `https://polygonscan.com/tx/0x${"b".repeat(64)}`,
    ]);
  });

  it("says the items are in My Items after a reload once the chain names the buyer, and reads out only that", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    onTestFinished(
      setRpcTransport(async (_chain, method) => {
        if (method !== "eth_call") throw new Error("down");
        await answered;
        return `0x${BOOK.buyer.slice(2).toLowerCase().padStart(64, "0")}`;
      }),
    );
    onTestFinished(() => (resetConfirmedForTests(), sessionStorage.clear()));
    const item = { name: "Rainbow Hat", image: "", category: "wearable" };
    resetConfirmedForTests();
    sessionStorage.setItem("dcl-shop-bought:v1", JSON.stringify([{ kind: "token", contractAddress: BOOK.collection, tokenId: ((3n << 216n) | 1n).toString(), hash: `0x${"a".repeat(64)}`, tradeId: null, item, account: BOOK.buyer.toLowerCase(), chainId: 137, at: Date.now() - 60_000 }]));
    saveReceipt({ ...RECEIPT, items: [{ name: "Rainbow Hat", quantity: 1, method: "credits", contractAddress: BOOK.collection, itemId: "3", chainId: 137 }] });
    renderAt(<SuccessPage />, { path: "/shop/success" });
    const said = await screen.findByRole("status");
    expect(said).toHaveTextContent(/^Your purchase was successful!$/);
    expect(said).toHaveAttribute("aria-atomic", "false");
    await act(async () => answer());
    await waitFor(() => expect(said).toHaveTextContent("You can find your item in the My Items tab."));
  });

  it("shows each item as its card, with its rarity's glow, its category and what it cost", async () => {
    saveReceipt({
      ...RECEIPT,
      items: [
        { name: "Asian Fox", quantity: 1, method: "credits", credits: 50, category: "wearable", wearableCategory: "mask", rarity: "epic", href: "/shop/item/0xabc/1", creator: BOOK.reseller },
        { name: "Old Receipt", quantity: 1, method: "credits", credits: 24 },
      ],
    });
    renderAt(<SuccessPage />, { path: "/shop/success" });
    await act(async () => {});
    const [credits, fox, old] = within(screen.getByTestId("success-done")).getAllByRole("listitem");
    expect(credits).toHaveTextContent("100 Credits Added to your account");
    expect(within(fox!).getByRole("link", { name: "Asian Fox" })).toHaveAttribute("href", "/shop/item/0xabc/1");
    expect(fox!.querySelector("[data-rarity]")).toHaveAttribute("data-rarity", "epic");
    // The card's own size: its amount has one too.
    expect(fox!.querySelector("[data-size]")).toHaveAttribute("data-size", "lg");
    await waitFor(() => expect(fox!.querySelector(`a[href="/shop/items/creator/${BOOK.reseller}"]`)?.parentElement).toHaveTextContent(/^by \S/));
    expect(fox).toHaveTextContent("50");
    // A receipt stored before the page kept the rarity and category still shows.
    expect(old).toHaveTextContent("Old Receipt");
    expect(old).toHaveTextContent("24");
  });

  it("links an item's creator once their name is known: a link with no name says nothing", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const read = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await answered;
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    });
    onTestFinished(() => read.mockRestore());
    saveReceipt({ ...RECEIPT, items: [{ name: "Asian Fox", quantity: 1, method: "credits", credits: 50, creator: `0x${"c7".repeat(20)}` }] });
    renderAt(<SuccessPage />, { path: "/shop/success" });
    await act(async () => {});
    const done = screen.getByTestId("success-done");
    const links = () => within(done).queryAllByRole("link").filter((a) => a.getAttribute("href")!.startsWith("/shop/items/creator/"));
    expect(done).toHaveTextContent("Asian Fox");
    expect(links()).toEqual([]);
    await act(async () => answer());
    await waitFor(() => expect(links()).toHaveLength(1));
    expect(links()[0]).toHaveAccessibleName(/\S/);
  });

  it("a managed wallet sees no explorer jargon", () => {
    saveReceipt(RECEIPT);
    renderAt(<SuccessPage />, { session: "web2", path: "/shop/success" });
    expect(screen.queryByRole("link", { name: /receipt/i })).toBeNull();
  });

  it("unsettled: follows the transactions; a late receipt completes it, a revert says nothing was delivered", async () => {
    saveReceipt({ ...RECEIPT, settled: false });
    const demo = renderAt(<SuccessPage />, { path: "/shop/success" });
    expect(screen.getByTestId("success-pending")).toBeTruthy();
    demo.chain.receipts.set(`0x${"a".repeat(64)}`, "success");
    demo.chain.receipts.set(`0x${"b".repeat(64)}`, "success");
    await screen.findByTestId("success-done");
  });

  it("unsettled and reverted: failed", async () => {
    saveReceipt({ ...RECEIPT, settled: false });
    const demo = renderAt(<SuccessPage />, { path: "/shop/success" });
    demo.chain.receipts.set(`0x${"a".repeat(64)}`, "reverted");
    demo.chain.receipts.set(`0x${"b".repeat(64)}`, "success");
    await screen.findByTestId("success-failed");
  });
});

describe("the buy status page", () => {
  function renderStatus(path: string, s: Partial<DemoScenario> = {}) {
    const demo = createDemo({ session: "web3", ...s });
    const pattern = path.includes("/token/") ? "/shop/token/:contractAddress/:tokenId/buy/status" : "/shop/item/:contractAddress/:itemId/buy/status";
    render(
      <DemoShell demo={demo} path={path} pattern={pattern}>
        <BuyStatusPage />
      </DemoShell>,
    );
    return demo;
  }

  it("with a transaction: pending, then complete on its receipt", async () => {
    const hash = `0x${"c".repeat(64)}`;
    const demo = renderStatus(`/shop/token/${BOOK.collection}/42/buy/status?txHash=${hash}&chainId=137`, { handlers: { nfts: () => ({ data: [{ nft: { name: "Vintage Jacket" } }] }) } });
    expect(screen.getByTestId("buy-status").getAttribute("data-status")).toBe("pending");
    demo.chain.receipts.set(hash, "success");
    await waitFor(() => expect(screen.getByTestId("buy-status").getAttribute("data-status")).toBe("complete"));
    expect(screen.getByRole("link", { name: "View transaction" }).getAttribute("href")).toBe(`https://polygonscan.com/tx/${hash}`);
  });

  it("with a reverted transaction: failed, nothing delivered", async () => {
    const hash = `0x${"d".repeat(64)}`;
    const demo = renderStatus(`/shop/item/${BOOK.collection}/7/buy/status?txHash=${hash}&chainId=137`, { handlers: { items: () => ({ data: [] }) } });
    demo.chain.receipts.set(hash, "reverted");
    await waitFor(() => expect(screen.getByTestId("buy-status").getAttribute("data-status")).toBe("failed"));
  });

  it("without one: the account's own purchase record decides, or it says none was found", async () => {
    renderStatus(`/shop/item/${BOOK.collection}/7/buy/status`, {
      handlers: { userPurchases: () => ({ purchases: [{ id: "p", status: "PENDING", usdCents: 115, createdAt: 1, contractAddress: BOOK.collection, itemId: "7" }], total: 1 }), items: () => ({ data: [] }) },
    });
    await waitFor(() => expect(screen.getByTestId("buy-status").getAttribute("data-status")).toBe("pending"));
  });
});
