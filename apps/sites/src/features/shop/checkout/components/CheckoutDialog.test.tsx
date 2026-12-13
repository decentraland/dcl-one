// @vitest-environment jsdom
import "../../test-setup";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { DialogShell, useDialog } from "./CheckoutDialog";

/** A purchase dialog with one action, which a screen can disable (the network switch while the wallet asks) or remove. */
function Purchase({ action }: { action: "enabled" | "disabled" | "gone" }) {
  const dialog = useDialog(false, () => {});
  return (
    <DialogShell dialog={dialog} label="Buy Item" testId="purchase" busy={false} onClose={() => {}}>
      <button type="button">Cancel</button>
      {action === "gone" ? null : (
        <button type="button" disabled={action === "disabled"}>
          Switch network
        </button>
      )}
    </DialogShell>
  );
}

/** The dialog over a page that has a control of its own, which Tab must never reach while the dialog is open. */
function Page({ action }: { action: "enabled" | "disabled" | "gone" }) {
  return (
    <>
      <button type="button">Page action</button>
      <Purchase action={action} />
    </>
  );
}

describe("the checkout dialog's focus", () => {
  it("a focused control a screen disables hands the focus to the dialog, and Tab goes on to the dialog's own controls", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Page action="enabled" />);
    const dialog = screen.getByRole("dialog", { name: "Buy Item" });
    act(() => screen.getByRole("button", { name: "Switch network" }).focus());
    // Disabled while the wallet asks: no key reaches it, and nothing says the focus is stuck there.
    rerender(<Page action="disabled" />);
    expect(document.activeElement).toBe(dialog);
    await user.tab();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("Tab and Shift+Tab from the dialog itself go to its first and last controls, never the page's", async () => {
    const user = userEvent.setup();
    render(<Page action="enabled" />);
    const dialog = screen.getByRole("dialog", { name: "Buy Item" });
    expect(document.activeElement).toBe(dialog);
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Switch network" })).toHaveFocus();
    act(() => dialog.focus());
    await user.tab();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Page action" })).not.toHaveFocus();
  });

  it("a focused control that a screen removes leaves the focus on the dialog", () => {
    const { rerender } = render(<Page action="enabled" />);
    const dialog = screen.getByRole("dialog", { name: "Buy Item" });
    act(() => screen.getByRole("button", { name: "Switch network" }).focus());
    rerender(<Page action="gone" />);
    expect(document.activeElement).toBe(dialog);
  });

  it("leaves a focus lost in a dialog opened over it to that dialog", () => {
    /** A wallet's dialog over the purchase, whose own control a screen of its own removes. */
    const Above = ({ approve }: { approve: boolean }) => (
      <div role="dialog" aria-modal="true" aria-label="Wallet">
        {approve ? <button type="button">Approve</button> : <p>Approved</p>}
      </div>
    );
    const { rerender } = render(
      <>
        <Page action="enabled" />
        <Above approve />
      </>,
    );
    act(() => screen.getByRole("button", { name: "Approve" }).focus());
    // The purchase's screen changes in the same render: the focus the wallet's dialog lost is not the purchase's to take.
    rerender(
      <>
        <Page action="gone" />
        <Above approve={false} />
      </>,
    );
    expect(document.activeElement).not.toBe(screen.getByRole("dialog", { name: "Buy Item" }));
  });
});
