// @vitest-environment jsdom
import "../../test-setup";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { GroupProgress } from "@shop/model/purchase";
import CheckoutGroups from "./CheckoutGroups";

const progress = (keyId: string, status: GroupProgress["status"]): GroupProgress =>
  ({ keyId, key: { method: "credits", chainId: 137, contract: "0x" + "ab".repeat(20), call: { kind: "storeBuy" } }, lineIds: [], status, creditIds: [], txHash: null, failure: null, updatedAt: 0, attempts: 1 }) as unknown as GroupProgress;

const groups = (held: GroupProgress["status"], other: GroupProgress["status"]) => (
  <CheckoutGroups groups={[]} lines={[]} progress={[progress("held", held), progress("other", other)]} results={{}} walletNeededKeys={[]} running={false} canSendAgain />
);

describe("the checkout's payments", () => {
  it("says a payment waits while another of the checkout is in flight, wherever it is listed, and is ready once that one settles", () => {
    // Listed before the one in flight, with no result of its own (a reloaded page).
    const view = render(groups("idle", "pending"));
    const rows = () => screen.getAllByTestId("checkout-group");
    expect(rows().map((r) => r.getAttribute("data-tone"))).toEqual(["held", "busy"]);
    expect(rows()[0]!.textContent).toContain("Waiting for another payment in this checkout to be confirmed.");
    // A hand-off not yet followed to a hash holds it too.
    view.rerender(groups("idle", "submitted"));
    expect(rows()[0]!.getAttribute("data-tone")).toBe("held");
    // The other one settled: it is ready again.
    view.rerender(groups("idle", "confirmed"));
    expect(rows().map((r) => r.getAttribute("data-tone"))).toEqual(["idle", "done"]);
    expect(rows()[0]!.textContent).toContain("Ready to confirm");
  });

  it("draws a payment that failed or waits as a notice, with its transaction, and one under way as a line of progress", () => {
    const sent = { txHash: `0x${"1".repeat(64)}` as const };
    const failed = { ...progress("failed", "failed"), ...sent, failure: { message: "The payment was rejected." } } as GroupProgress;
    render(<CheckoutGroups groups={[]} lines={[]} progress={[failed, progress("held", "idle"), { ...progress("sent", "pending"), ...sent }]} results={{}} walletNeededKeys={[]} running={false} canSendAgain />);
    const [stopped, waiting, busy] = screen.getAllByTestId("checkout-group") as [HTMLElement, HTMLElement, HTMLElement];
    const error = within(stopped).getByRole("alert");
    expect([error.dataset.tone, error.textContent]).toEqual(["error", "The payment was rejected. View transaction"]);
    expect(within(error).getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(sent.txHash));
    expect(within(waiting).getByRole("status").dataset.tone).toBe("info");
    const line = within(busy).getByRole("status");
    expect([line.tagName, line.dataset.tone]).toEqual(["P", undefined]);
    expect(within(line).getByRole("link", { name: "View transaction" })).toBeInTheDocument();
  });

  it("warns about a payment whose answer never came, which may have been charged", () => {
    const sent = progress("lost", "submitted");
    render(<CheckoutGroups groups={[]} lines={[]} progress={[{ ...sent, key: { ...sent.key, method: "mana" } }]} results={{}} walletNeededKeys={[]} running={false} canSendAgain />);
    const notice = screen.getByText(/^We can't tell whether this payment went through/).closest<HTMLElement>("[role]");
    expect(notice?.dataset.tone).toBe("warning");
  });
});
