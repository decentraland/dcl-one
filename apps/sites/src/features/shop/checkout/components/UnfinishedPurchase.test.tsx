// @vitest-environment jsdom
import "../../test-setup";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import type { CartLine, GroupProgress } from "@shop/model/purchase";
import UnfinishedPurchase from "./UnfinishedPurchase";

type Props = ComponentProps<typeof UnfinishedPurchase>;

const HASH = `0x${"1".repeat(64)}` as const;
const names = ["Black Sun Glasses", "Party Bundle", "Rainbow Hat", "Green Hoodie"];
const lines = names.map((name, i) => ({ id: `line-${i}`, display: { name } }) as CartLine);

const payment = (status: GroupProgress["status"], over: Partial<GroupProgress> = {}, method: "credits" | "mana" = "credits"): GroupProgress =>
  ({
    keyId: `${method}-${over.lineIds?.join() ?? status}`,
    key: { method, chainId: 137, contract: `0x${"ab".repeat(20)}`, call: { kind: "storeBuy" } },
    lineIds: ["line-0"],
    status,
    creditIds: [],
    txHash: null,
    failure: null,
    updatedAt: 0,
    attempts: 1,
    ...over,
  }) as unknown as GroupProgress;

function show(payments: GroupProgress[], over: Partial<Props> = {}) {
  const spies = { onCheckAgain: vi.fn(), onResume: vi.fn(), onStartOver: vi.fn() };
  render(<UnfinishedPurchase titleId="t" payments={payments} results={{}} lines={lines} canSendAgain managed={false} canResume signedIn {...spies} {...over} />);
  const notice = screen.getByTestId("cart-unfinished");
  const [title, message] = [...notice.querySelectorAll("p")].map((p) => p.textContent);
  return { ...spies, notice, title, message, says: () => within(notice).getAllByRole("listitem").map((li) => li.textContent) };
}

const CONFIRMING = "A purchase from this cart is still being confirmed";
const UNFINISHED = "A purchase from this cart didn't finish";
const cancelled = { failure: { kind: "rejected" as const, message: "You cancelled the request in your wallet." } };

describe("the notice of a purchase with one payment", () => {
  it.each<[string, GroupProgress, string, string, string]>([
    ["failed", payment("failed", cancelled), "error", UNFINISHED, "You cancelled the request in your wallet."],
    ["failed on chain", payment("failed", { txHash: HASH, failure: { kind: "reverted", message: "The transaction failed on-chain. Nothing was bought." } }), "error", UNFINISHED, "The transaction failed on-chain. Nothing was bought. View transaction"],
    ["expired", payment("expired"), "error", UNFINISHED, "The reservation expired before it was used. Nothing was charged."],
    ["never started", payment("idle"), "warning", UNFINISHED, "Not paid yet."],
    ["was being prepared when the page went", payment("authorizing"), "warning", UNFINISHED, "Not paid yet."],
    ["has a transaction", payment("submitted", { txHash: HASH }), "info", CONFIRMING, "Sent. Waiting for the network… View transaction"],
    ["was handed to the wallet", payment("submitted"), "info", CONFIRMING, "Sent. Confirm in your wallet if it asks…"],
    ["is on the network", payment("pending", { txHash: HASH }), "info", CONFIRMING, "Waiting for the network to confirm it. This can take a few minutes. View transaction"],
    ["has no answer, and nothing of it was kept", payment("submitted", {}, "mana"), "warning", CONFIRMING, "We can't tell whether this payment went through, and it can't be sent again from here. Check My Items to see if it arrived."],
  ])("that %s: says what became of it, once, in its tone", (_, only, tone, title, message) => {
    const shown = show([only]);
    expect([shown.notice.dataset.tone, shown.title, shown.message]).toEqual([tone, title, message]);
    expect(shown.notice).toHaveAttribute("role", "status");
    expect(within(shown.notice).queryByRole("list")).toBeNull();
    expect(screen.getByText(title)).toHaveAttribute("id", "t");
    if (only.txHash) expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(HASH));
  });

  it("says when to look again while the relay asks to wait", () => {
    const sent = payment("submitted");
    const results: Props["results"] = { [sent.keyId]: { status: "pending", txHash: null, wait: "Try again in 5 minutes." } };
    const { notice, message } = show([sent], { results });
    expect([notice.dataset.tone, message]).toEqual(["warning", "Payment unconfirmed. Check your wallet before retrying. Try again in 5 minutes."]);
  });

  it("never sends an email account to a wallet", () => {
    const sent = payment("submitted");
    expect(show([sent], { managed: true }).message).toBe("Sent. Waiting for an answer…");
    const results: Props["results"] = { [sent.keyId]: { status: "pending", txHash: null, wait: "Try again in 5 minutes." } };
    render(<UnfinishedPurchase titleId="u" payments={[sent]} results={results} lines={lines} canSendAgain managed canResume signedIn onCheckAgain={() => {}} onResume={() => {}} onStartOver={() => {}} />);
    expect(screen.getByText("Payment unconfirmed. Check My Items before retrying. Try again in 5 minutes.")).toBeVisible();
  });
});

describe("the notice of a purchase with several payments", () => {
  it("names what each one left buys, and says the others won't be charged again", () => {
    const { says, notice } = show([
      payment("confirmed", { txHash: HASH, lineIds: ["gone"] }),
      payment("failed", { ...cancelled, lineIds: ["line-0"] }),
      payment("idle", { lineIds: ["line-1", "line-2"] }, "mana"),
    ]);
    expect(says()).toEqual([
      "Black Sun Glasses: You cancelled the request in your wallet.",
      "Party Bundle and Rainbow Hat: Not paid yet.",
      "Another payment went through and won't be charged again. View transaction",
    ]);
    expect(notice.dataset.tone).toBe("error");
    expect(screen.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(HASH));
  });

  it("holds the ones that wait on another, with nothing to do but wait", () => {
    const { says, notice, title } = show([payment("idle", { lineIds: ["line-0"] }), payment("pending", { lineIds: names.map((_, i) => `line-${i}`), txHash: HASH })]);
    expect(says()).toEqual([
      "Black Sun Glasses: Waiting for another payment in this checkout to be confirmed.",
      "Black Sun Glasses and 3 more: Waiting for the network to confirm it. This can take a few minutes. View transaction",
    ]);
    expect([notice.dataset.tone, title]).toEqual(["info", CONFIRMING]);
  });

  it("links every payment that went through, and tells one whose items were removed", () => {
    const { says, notice } = show([payment("confirmed", { txHash: HASH, lineIds: ["a"] }), payment("confirmed", { txHash: `0x${"2".repeat(64)}`, lineIds: ["b"] }), payment("submitted", { lineIds: ["removed"] }, "mana")], { canSendAgain: false });
    expect(says()).toEqual([
      "An item you removed: We can't tell whether this payment went through, and it can't be sent again from here. Check My Items to see if it arrived.",
      "Other payments went through and won't be charged again. View transaction View transaction",
    ]);
    expect(notice.dataset.tone).toBe("warning");
  });
});

describe("the way on from a purchase that isn't over", () => {
  it("only checks one that was sent: it is never resumed nor dropped", () => {
    const { onCheckAgain, onResume } = show([payment("pending", { txHash: HASH })], { canResume: false });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Resume|Start over/ })).toBeNull();
  });

  it("resumes or drops one that wasn't", () => {
    const { onCheckAgain, onResume, onStartOver } = show([payment("failed", cancelled)]);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect([onResume, onStartOver, onCheckAgain].map((f) => f.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it.each([
    ["it can't be resumed now", { canResume: false }],
    ["nobody is signed in", { signedIn: false }],
  ])("keeps Resume off while %s", (_, over) => {
    show([payment("failed", cancelled)], over);
    expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  });
});
