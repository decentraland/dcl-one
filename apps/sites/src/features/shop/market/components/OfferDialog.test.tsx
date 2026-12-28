// @vitest-environment jsdom
import "../../test-setup";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createCartStore, ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { landNetwork } from "@shop/land/contracts";
import { COLLECTION, fixtureHost, TOKEN_ID } from "../../discovery/fixtures";
import { OfferDialog } from "./OfferDialog";

/** The dialog for an account the page has no signer for, on a token of `chainId`. */
function withNoSigner(chainId: 1 | 137, { session = "web3", connects = true }: { session?: "web2" | "web3"; connects?: boolean } = {}) {
  const onConnectWallet = vi.fn();
  const host = { ...fixtureHost(session), provider: null, onConnectWallet: connects ? onConnectWallet : undefined };
  const target = { chainId, contractAddress: chainId === 1 ? landNetwork(1).land : COLLECTION, tokenId: TOKEN_ID } as const;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ShopWalletProvider host={host} cart={createCartStore({ storage: () => null })}>
          <OfferDialog subject={{ target, name: "Nacho Hat", image: "", owner: null, href: "/x" } as Parameters<typeof OfferDialog>[0]["subject"]} isOwner={false} onClose={vi.fn()} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { dialog: screen.getByRole("dialog", { name: "Make an offer" }), onConnectWallet };
}

describe("the offer dialog when the account can't sign one here", () => {
  it("on Ethereum says that offers are made from a web3 wallet, in Ethereum's MANA, and connects one", () => {
    const { dialog, onConnectWallet } = withNoSigner(1);
    const note = within(dialog).getByTestId("shop-offer-needs-wallet");
    expect(note).toHaveTextContent("Offers on Ethereum are made in MANA from a web3 wallet, which also pays the network fee.");
    expect(note.querySelector("[data-network='ethereum']")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Offer amount")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect a wallet" }));
    expect(onConnectWallet).toHaveBeenCalledTimes(1);
  });

  it("on Ethereum never asks an email account for a wallet: it says that this account can't offer there", () => {
    const { dialog } = withNoSigner(1, { session: "web2" });
    expect(within(dialog).getByTestId("shop-offer-not-here")).toHaveTextContent("You can't make offers on Ethereum from this account.");
    expect(dialog).not.toHaveTextContent(/wallet/);
    expect(within(dialog).queryByRole("button", { name: "Connect a wallet" })).toBeNull();
    expect(within(dialog).queryByLabelText("Offer amount")).toBeNull();
  });

  it("on Ethereum offers no button where the page can't connect a wallet", () => {
    const { dialog } = withNoSigner(1, { connects: false });
    expect(within(dialog).getByTestId("shop-offer-needs-wallet")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Connect a wallet" })).toBeNull();
  });

  it("on Polygon, where an email account offers too, only says that a wallet has to sign", () => {
    const { dialog, onConnectWallet } = withNoSigner(137, { session: "web2" });
    expect(within(dialog).queryByTestId("shop-offer-needs-wallet")).toBeNull();
    expect(within(dialog).getByTestId("shop-wallet-required")).toHaveTextContent(/^Making an offer needs a web3 wallet to sign for 0x/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect a wallet" }));
    expect(onConnectWallet).toHaveBeenCalledTimes(1);
  });
});
