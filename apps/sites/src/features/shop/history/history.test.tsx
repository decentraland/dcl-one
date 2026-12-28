// @vitest-environment jsdom
import "../test-setup";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { createDemo, DemoShell, type DemoScenario } from "../checkout/demo";
import { BOOK } from "@shop/payment/fixtures";
import ActivityPage from "./ActivityPage";
import BuyStatusPage from "./BuyStatusPage";
import { saveReceipt, type SuccessNavState } from "./receipt";
import SuccessPage from "./SuccessPage";

function renderAt(node: React.ReactNode, s: Partial<DemoScenario> & { path: string; pattern?: string }) {
  const demo = createDemo({ session: "web3", ...s });
  render(
    <DemoShell demo={demo} path={s.path} routes={{ "/shop/items": <p>ITEMS PAGE</p> }}>
      {node}
    </DemoShell>,
  );
  return demo;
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
            return offset > 0 && down ? DOWN : { purchases: [bought(offset + 1)], total: 2 };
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
      expect(screen.getAllByTestId("purchase-order")).toHaveLength(1);
      // One control for the same page: the notice's, until it loads.
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      up();
      fireEvent.click(within(partial).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getAllByTestId("purchase-order")).toHaveLength(2));
      expect(offsets).toEqual([0, 1, 1]);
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
    expect(fox!.querySelector('[data-size="lg"]')).not.toBeNull();
    await waitFor(() => expect(fox!.querySelector(`a[href="/shop/items/creator/${BOOK.reseller}"]`)?.parentElement).toHaveTextContent(/^by \S/));
    expect(fox).toHaveTextContent("50");
    // A receipt stored before the page kept the rarity and category still shows.
    expect(old).toHaveTextContent("Old Receipt");
    expect(old).toHaveTextContent("24");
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
