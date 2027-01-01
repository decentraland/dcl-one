// @vitest-environment jsdom
import "../../test-setup";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";

import type { CartLine, GroupProgress } from "@shop/model/purchase";
import type { UnpaidGroup } from "../useCheckout";
import accessibility from "../../ShopAccessibility.module.css";
import UnfinishedPurchase from "./UnfinishedPurchase";

type Props = ComponentProps<typeof UnfinishedPurchase>;

const HASH = `0x${"1".repeat(64)}` as const;
const names = ["Black Sun Glasses", "Party Bundle", "Rainbow Hat", "Green Hoodie"];
const lines = names.map((name, i) => ({ id: `line-${i}`, display: { name }, asset: { token: { kind: "item" } }, quantity: 1 }) as CartLine);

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

const MANA = 10n ** 18n;
/** What Resume charges for `of`: 12 Credits, or 2.5 MANA. */
const priced = (of: GroupProgress, total: object = of.key.method === "credits" ? { method: "credits", quoted: 120, charged: 120 } : { method: "mana", amount: (5n * MANA) / 2n }) => ({ keyId: of.keyId, total, held: false }) as UnpaidGroup;

function show(payments: GroupProgress[], over: Partial<Props> = {}) {
  const spies = { onCheckAgain: vi.fn(), onResume: vi.fn(), onDismiss: vi.fn() };
  const drawn = (of: GroupProgress[]) => <UnfinishedPurchase titleId="t" payments={of} unpaid={of.map((p) => priced(p))} notTaken={{}} results={{}} lines={lines} canSendAgain managed={false} canResume signedIn {...spies} {...over} />;
  const view = render(drawn(payments));
  const notice = screen.getByTestId("cart-unfinished");
  const [title, message] = [...notice.querySelectorAll("p")].map((p) => p.textContent);
  return { ...spies, notice, title, message, rerender: (now: GroupProgress[]) => view.rerender(drawn(now)), says: () => within(notice).getAllByRole("listitem").map((li) => li.textContent) };
}

const CONFIRMING = "A purchase from this cart is still being confirmed";
const UNFINISHED = "A purchase from this cart didn't finish";
const cancelled = { failure: { kind: "rejected" as const, message: "The request was cancelled." } };

describe("the notice of a purchase with one payment", () => {
  it.each<[string, GroupProgress, string, string, string]>([
    ["failed", payment("failed", cancelled), "error", UNFINISHED, "The request was cancelled. Not paid yet: Black Sun Glasses for 12 Credits."],
    ["failed on chain", payment("failed", { txHash: HASH, failure: { kind: "reverted", message: "The transaction failed on-chain. Nothing was bought." } }), "error", UNFINISHED, "The transaction failed on-chain. Nothing was bought. Not paid yet: Black Sun Glasses for 12 Credits. View transaction"],
    ["expired", payment("expired"), "error", UNFINISHED, "The reservation expired before it was used. Not paid yet: Black Sun Glasses for 12 Credits."],
    ["never started", payment("idle"), "warning", UNFINISHED, "Not paid yet: Black Sun Glasses for 12 Credits."],
    ["never started, in MANA", payment("idle", {}, "mana"), "warning", UNFINISHED, "Not paid yet: Black Sun Glasses for 2.5 MANA on Polygon."],
    ["was being prepared when the page went", payment("authorizing"), "warning", UNFINISHED, "Not paid yet: Black Sun Glasses for 12 Credits."],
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
    if (only.txHash) expect(screen.getByRole("link", { name: "View transaction (opens in a new tab)" })).toHaveAttribute("href", expect.stringContaining(HASH));
  });

  it.each<[string, GroupProgress["failure"], string]>([
    ["can't buy any more", cancelled.failure, "The request was cancelled. Not paid yet: Black Sun Glasses for 12 Credits. 12 of your Credits are on hold from a purchase that didn't finish. They come back on their own in a few minutes."],
    ["reverted", { kind: "reverted", message: "Reverted." }, "Reverted. Not paid yet: Black Sun Glasses for 12 Credits. You need more Credits to pay for it."],
    ["may have been sent", { kind: "rejected", message: "It may have gone through.", maybeSent: true }, "It may have gone through. Not paid yet: Black Sun Glasses for 12 Credits. You need more Credits to pay for it."],
  ])("always says why Resume can't pay one that %s, while enough Credits are on hold", (_, failure, message) => {
    const only = payment("failed", { failure });
    const shown = show([only], { unpaid: [{ ...priced(only), key: only.key, held: true }], canResume: false, returning: { credits: 12, purchases: 1, enough: true } });
    expect(screen.getByTestId("resume-checkout")).toBeDisabled();
    expect(shown.message).toBe(message);
  });

  it.each<[string, "credits" | "mana", boolean]>([
    ["a MANA payment that may still buy, which holds no Credits", "mana", true],
    ["another Credits payment that may still buy", "credits", false],
  ])("beside %s: a cancelled Credits payment says what it waits for", (_, method, onHold) => {
    const other = payment("failed", { lineIds: ["line-1"], failure: { kind: "reverted", message: "Reverted." } }, method);
    const mine = payment("failed", cancelled);
    const { notice } = show([other, mine], { unpaid: [priced(other), { ...priced(mine), key: mine.key, held: true }], canResume: false, returning: { credits: 12, purchases: 1, enough: true } });
    const said = ["12 of your Credits are on hold from a purchase that didn't finish. They come back on their own in a few minutes.", "You need more Credits to pay for it."];
    const [shown, hidden] = onHold ? said : [...said].reverse();
    expect(notice).toHaveTextContent(shown!);
    expect(notice).not.toHaveTextContent(hidden!);
  });

  it.each<[string, "credits" | "mana", number, string]>([
    ["Credits", "credits", 137, "Not paid yet: Black Sun Glasses, to be paid in Credits."],
    ["MANA on Polygon", "mana", 137, "Not paid yet: Black Sun Glasses, to be paid in MANA on Polygon."],
    ["MANA on Ethereum", "mana", 1, "Not paid yet: Black Sun Glasses, to be paid in MANA on Ethereum."],
  ])("still says it is paid in %s when its price can't be told", (_, method, chainId, message) => {
    const only = payment("idle", {}, method);
    expect(show([{ ...only, key: { ...only.key, chainId: chainId as 1 } }], { unpaid: [], canResume: false }).message).toBe(message);
    // The network is said only to a screen reader: on screen, MANA's mark has it.
    const network = screen.queryByText(/^on (Polygon|Ethereum)$/);
    if (method === "mana") expect(network).toHaveClass(accessibility.visuallyHidden!);
    else expect(network).toBeNull();
  });

  it.each([
    ["one Credit", { method: "credits", quoted: 10, charged: 10 }, 1, "Not paid yet: Black Sun Glasses for 1 Credit."],
    ["what is charged after a discount", { method: "credits", quoted: 360, charged: 300 }, 3, "Not paid yet: Black Sun Glasses × 3 for 30 Credits."],
  ])("counts %s", (_, total, quantity, message) => {
    const only = payment("idle");
    const several = lines.map((l) => ({ ...l, quantity }));
    expect(show([only], { lines: several, unpaid: [priced(only, total)] }).message).toBe(message);
  });

  it.each<[string, "credits" | "mana", boolean, string]>([
    ["Credits", "credits", false, "Not paid yet: Black Sun Glasses for 12 Credits. You need more Credits to pay for it."],
    ["MANA", "mana", false, "Not paid yet: Black Sun Glasses for 2.5 MANA on Polygon. It can't be paid in MANA right now."],
    ["MANA, while Resume pays the others", "mana", true, "Not paid yet: Black Sun Glasses for 2.5 MANA on Polygon. Resume leaves it out: it can't be paid in MANA right now."],
  ])("says why Resume can't take a payment in %s", (_, method, canResume, message) => {
    const only = payment("idle", {}, method);
    expect(show([only], { unpaid: [{ ...priced(only), held: true }], canResume }).message).toBe(message);
  });

  it.each([
    ["Credits", "credits", "Not paid yet: Black Sun Glasses, to be paid in Credits. Resume leaves it out: it can't be paid in Credits right now."],
    ["MANA", "mana", "Not paid yet: Black Sun Glasses, to be paid in MANA on Polygon. Resume leaves it out: it can't be paid in MANA right now."],
  ] as const)("says that Resume leaves out a payment in %s that has no price now", (_, method, message) => {
    expect(show([payment("idle", {}, method)], { unpaid: [] }).message).toBe(message);
  });

  it.each([
    ["Credits", "credits", true, "Not paid yet: Black Sun Glasses, to be paid in Credits. Resume leaves it out: the way it's sold has changed."],
    ["MANA", "mana", true, "Not paid yet: Black Sun Glasses, to be paid in MANA on Polygon. Resume leaves it out: the way it's sold has changed."],
    ["Credits, with nothing else to resume", "credits", false, "Not paid yet: Black Sun Glasses, to be paid in Credits. Resume can't pay for it: the way it's sold has changed."],
    ["MANA, with nothing else to resume", "mana", false, "Not paid yet: Black Sun Glasses, to be paid in MANA on Polygon. Resume can't pay for it: the way it's sold has changed."],
  ] as const)("says that Resume doesn't take a payment in %s whose item is sold another way now", (_, method, canResume, message) => {
    const only = payment("idle", {}, method);
    expect(show([only], { unpaid: [], notTaken: { [only.keyId]: "resold" }, canResume }).message).toBe(message);
  });

  it("says why Resume is off when its MANA is all gone", () => {
    const only = payment("idle", {}, "mana");
    expect(show([only], { unpaid: [], notTaken: { [only.keyId]: "method" }, canResume: false }).message).toBe("Not paid yet: Black Sun Glasses, to be paid in MANA on Polygon. It can't be paid in MANA right now.");
  });

  it.each([
    ["the item", ["removed"], "The item you removed won't be charged."],
    ["the items", ["removed", "removed-too"], "The items you removed won't be charged."],
  ])("says that %s removed since won't be charged", (_, lineIds, message) => {
    expect(show([payment("idle", { lineIds })], { unpaid: [] }).message).toBe(message);
  });

  it.each<[string, Partial<GroupProgress>, string]>([
    ["interrupts when it fails while it is waited for here", { txHash: HASH, status: "pending" }, "alert"],
    ["waits its turn when it had failed before, which the purchase window said", { status: "idle" }, "status"],
  ])("%s", (_, before, role) => {
    const { rerender } = show([{ ...payment("idle"), ...before }]);
    expect(screen.getByTestId("cart-unfinished")).toHaveAttribute("role", "status");
    rerender([payment("failed", { ...cancelled, txHash: HASH })]);
    expect(screen.getByTestId("cart-unfinished")).toHaveAttribute("role", role);
    expect(screen.getByTestId("cart-unfinished").dataset.tone).toBe("error");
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
    render(<UnfinishedPurchase titleId="u" payments={[sent]} unpaid={[]} notTaken={{}} results={results} lines={lines} canSendAgain managed canResume signedIn onCheckAgain={() => {}} onResume={() => {}} onDismiss={() => {}} />);
    expect(screen.getByText("Payment unconfirmed. Check My Items before retrying. Try again in 5 minutes.")).toBeVisible();
  });
});

describe("the notice of a purchase whose discount ended", () => {
  const failure = { kind: "refused" as const, message: "This item is no longer available, so nothing was bought.", final: true as const, gone: true as const, discountEnded: true as const };
  const ended = payment("failed", { failure });
  const ENDED = /This discount has ended, so nothing was bought\. Refresh the page to see the current price\./;

  it("says so while the page it ended on is open, and not once it was refreshed", () => {
    expect(show([ended], { results: { [ended.keyId]: { status: "failed", failure, released: [] } } }).notice).toHaveTextContent(ENDED);
    cleanup();
    expect(show([ended]).notice).toHaveTextContent(failure.message);
  });

  it("says what it said before once an earlier try may have bought it", () => {
    const { notice } = show([ended], { results: { [ended.keyId]: { status: "failed", failure: { ...failure, maybeSent: true }, released: [] } } });
    expect(notice).not.toHaveTextContent(ENDED);
    expect(notice).toHaveTextContent(failure.message);
  });
});

describe("the notice of a purchase whose discount ended after another payment", () => {
  it.each(["confirmed", "submitted"] as const)("keeps what it said before: %s", (status) => {
    const failure = { kind: "refused" as const, message: "This item is no longer available, so nothing was bought.", final: true as const, gone: true as const, discountEnded: true as const };
    const ended = payment("failed", { failure, lineIds: ["line-0"] });
    const other = payment(status, { txHash: HASH, lineIds: ["line-1"] }, "mana");
    // The other payment as the checkout stored it, before this page loaded: it has no result here.
    const { notice } = show([other, ended], { results: { [ended.keyId]: { status: "failed", failure, released: [] } } });
    expect(notice).toHaveTextContent(failure.message);
    expect(notice).not.toHaveTextContent("This discount has ended");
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
      "The request was cancelled. Not paid yet: Black Sun Glasses for 12 Credits.",
      "Not paid yet: Party Bundle and Rainbow Hat for 2.5 MANA on Polygon.",
      "Another payment went through and won't be charged again. View transaction",
    ]);
    expect(notice.dataset.tone).toBe("error");
    expect(screen.getByRole("link", { name: "View transaction (opens in a new tab)" })).toHaveAttribute("href", expect.stringContaining(HASH));
  });

  it("says an expired reservation charged nothing while another payment is being confirmed", () => {
    const { says } = show([payment("expired", { lineIds: ["line-0"] }), payment("pending", { lineIds: ["line-1"], txHash: HASH })]);
    expect(says()[0]).toBe("Black Sun Glasses: The reservation expired before it was used. Nothing was charged.");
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
      "Other payments went through and won't be charged again. View transaction 1 View transaction 2",
    ]);
    expect(notice.dataset.tone).toBe("warning");
    expect(within(notice).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["View transaction 1", expect.stringContaining(HASH)],
      ["View transaction 2", expect.stringContaining("2".repeat(64))],
    ]);
  });

  it("numbers a payment's own link beside those of the ones that went through", () => {
    const { says } = show([payment("confirmed", { txHash: HASH, lineIds: ["a"] }), payment("failed", { ...cancelled, txHash: `0x${"2".repeat(64)}`, lineIds: ["removed"] })]);
    expect(says()).toEqual([
      "The request was cancelled. The item you removed won't be charged. View transaction 1",
      "Another payment went through and won't be charged again. View transaction 2",
    ]);
  });
});

describe("the way on from a purchase that isn't over", () => {
  it("only checks one that was sent: it is never resumed nor dropped", () => {
    const { onCheckAgain, onResume } = show([payment("pending", { txHash: HASH })], { canResume: false });
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Resume|Dismiss/ })).toBeNull();
  });

  it("resumes or drops one that wasn't", () => {
    const { onCheckAgain, onResume, onDismiss } = show([payment("failed", cancelled)]);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect([onResume, onDismiss, onCheckAgain].map((f) => f.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it.each([
    ["it can't be resumed now", { canResume: false }],
    ["nobody is signed in", { signedIn: false }],
  ])("keeps Resume off while %s", (_, over) => {
    show([payment("failed", cancelled)], over);
    expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  });
});
