// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { BOOK } from "@shop/payment/fixtures";
import { nftRow } from "@/features/shop/market/fixtures";
import { fakeWallet } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

describe("when an owner confirms a listing price", () => {
  it("goes from the price to its check and back with the keyboard, and Escape leaves with nothing signed", async () => {
    const user = userEvent.setup();
    const wallet = fakeWallet();
    const m = mountShop({
      path: `/shop/token/${BOOK.collection}/105313/sell`,
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [], total: 0 } }) },
        {
          method: "GET",
          path: /^\/v1\/nfts$/,
          reply: () => ({ body: { data: [nftRow({ tokenId: "105313", itemId: "8", name: "Cyber Boots", owner: wallet.address })], total: 1 } }),
        },
      ],
    });
    await user.type(await screen.findByRole("textbox", { name: "Price" }), "7.25{Enter}");
    const dialog = screen.getByTestId("shop-sell");
    // The focus stays in the dialog, never on the button that signs: a second Enter lists nothing.
    const confirm = await screen.findByTestId("shop-sell-confirm");
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    expect(within(confirm).getByRole("button", { name: "Sell for 7.25 MANA" })).not.toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("shop-sell-confirm")).toBeInTheDocument();
    await user.click(within(confirm).getByRole("button", { name: "Back" }));
    expect(within(dialog).getByRole("textbox", { name: "Price" })).toHaveValue("7.25");
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    await screen.findByTestId("shop-sell-confirm");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/105313`));
    expect(wallet.signed).toHaveLength(0);
  });
});
