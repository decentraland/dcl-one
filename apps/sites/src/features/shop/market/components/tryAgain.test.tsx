// @vitest-environment jsdom
import "../../test-setup";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { signInNow } from "@dcl/one-ui/apps/shop/checkout/sign-in-turn";
import type { Exit } from "@shop/checkout/chain/attempts";
import { EarlierMayRunError, OutcomeUnknownError } from "../lib/tx";
import { fakeWallet } from "../testing";
import { retryOf, TryAgainBody } from "./tryAgain";

const EXIT: Exit = { call: "0x1", open: ["1"], revision: "r" };

describe("TryAgainBody", () => {
  function show(exit: Exit = EXIT, { kind = "web3" as "web3" | "managed", check = "wait" as "items" | "wait" | "listing" | "order" | "offer" } = {}) {
    const [onRetry, onEnds, onClose] = [vi.fn(), vi.fn(), vi.fn()];
    const wallet = fakeWallet();
    const host = (signer: string): ShopWalletHost => ({
      identity: { signer, ephemeral: { address: `0x${"0".repeat(39)}1`, privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
      walletKind: kind,
      web3Usable: true,
      provider: () => wallet,
    });
    const page = (signer: string) => (
      <MemoryRouter>
        <ShopWalletProvider host={host(signer)}>
          <TryAgainBody testId="warned" exit={exit} chainId={137} check={check} onClose={onClose} onRetry={onRetry} onEnds={onEnds}>
            <p>The item</p>
          </TryAgainBody>
        </ShopWalletProvider>
      </MemoryRouter>
    );
    const { rerender } = render(page(wallet.address));
    return { onRetry, onEnds, signInAs: (signer: string) => rerender(page(signer)) };
  }

  it("names no wallet to an email account, in any of its words", () => {
    for (const exit of [EXIT, { ...EXIT, other: true }])
      for (const check of ["items", "wait", "listing", "order", "offer"] as const) {
        show(exit, { kind: "managed", check });
        expect(screen.getAllByTestId("warned").at(-1)).not.toHaveTextContent(/wallet/i);
      }
  });

  it.each([
    ["items", "check My items"],
    ["wait", "wait a few minutes"],
  ] as const)("says what to do before another try: %s", (check, says) => {
    show(EXIT, { check });
    expect(screen.getByRole("alert").textContent).toBe(`We couldn't confirm your last try. It may still go through, so ${says} before you try again. If it's pending in your wallet, cancel it there first.`);
  });

  it("says which earlier removal may still run when it was another listing's", () => {
    show({ ...EXIT, other: true }, { check: "order" });
    expect(screen.getByRole("alert").textContent).toBe("We couldn't confirm an earlier try to remove another listing of this item. It may still go through and remove this one too. Check My items first. If this listing is still for sale, you can try again.");
  });

  it("says what trying to cancel an older offer again may do, and when the earlier try was for another one", () => {
    show(EXIT, { check: "offer" });
    expect(screen.getByRole("alert").textContent).toBe("We couldn't confirm your last try to cancel this offer. If the offer is still open, you can try again. If the last try also goes through, it could cancel a newer offer you made on this item too.");
    cleanup();
    show({ ...EXIT, other: true }, { check: "offer" });
    expect(screen.getByRole("alert").textContent).toBe("We couldn't confirm an earlier try to cancel another offer you made on this item. It may still go through and cancel this one too. If this offer is still open, you can try again.");
  });

  it("links every earlier transaction it knows of", () => {
    const hashes = [`0x${"a".repeat(64)}`, `0x${"b".repeat(64)}`];
    show({ ...EXIT, hashes });
    expect(within(screen.getByRole("alert")).getAllByRole("link").map((link) => link.getAttribute("href")!.slice(-66))).toEqual(hashes);
  });

  it("tries again once pressed, and never for another account or a new sign-in", () => {
    const { onRetry, onEnds, signInAs } = show();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect([onRetry.mock.calls.length, onEnds.mock.calls.length]).toEqual([1, 0]);
    signInAs(`0x${"e".repeat(40)}`);
    expect(onEnds).toHaveBeenCalled();
    expect(screen.queryByTestId("warned")).toBeNull();
    const old = show({ ...EXIT, signIn: signInNow() - 1 });
    expect([old.onEnds.mock.calls.length, old.onRetry.mock.calls.length]).toEqual([1, 0]);
  });
});

it("offers a retry only for an earlier one that may still run, and only where it is let", () => {
  expect([new EarlierMayRunError(undefined, true, undefined, EXIT), new EarlierMayRunError(), new OutcomeUnknownError(), new Error("x")].map(retryOf)).toEqual([EXIT, null, null, null]);
});
