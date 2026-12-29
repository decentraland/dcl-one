// @vitest-environment jsdom
import "../../test-setup";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { createCartStore, ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { fixtureHost, type SessionKind } from "../../discovery/fixtures";
import { useSignerBlock } from "./tokenDialog";

function Blocked({ managed }: { managed: boolean }) {
  const block = useSignerBlock({ what: "Selling Nacho Hat", managed, sendsOn: null });
  return (
    <>
      <p data-testid="said">{block?.text}</p>
      {block?.action}
    </>
  );
}

/** What an account with nothing here to sign for it is told, and what each way on that it is offered runs. */
function told(session: SessionKind, managed: boolean, { connects = true, web3Usable = true } = {}) {
  const [onSignIn, onConnectWallet] = [vi.fn(), vi.fn()];
  const host = { ...fixtureHost(session), provider: null, web3Usable, onSignIn, onConnectWallet: connects ? onConnectWallet : undefined };
  render(
    <ShopWalletProvider host={host} cart={createCartStore({ storage: () => null })}>
      <Blocked managed={managed} />
    </ShopWalletProvider>,
  );
  const button = screen.queryByRole("button");
  if (button) fireEvent.click(button);
  return [screen.getByTestId("said").textContent, button?.textContent ?? null, onSignIn.mock.calls.length, onConnectWallet.mock.calls.length];
}

describe("a dialog of an account with nothing here to sign for it", () => {
  it("should ask an email account to sign in again for what its own signer does", () => {
    expect(told("web2", true)).toEqual(["Sign in again to continue.", "Sign in", 1, 0]);
  });

  it("should tell an email account that what needs a wallet isn't available to it, and offer it none", () => {
    expect(told("web2", false)).toEqual(["Selling Nacho Hat isn't available from this account.", null, 0, 0]);
  });

  it.each([true, false])("should ask one nobody knows how it signed in to sign in again, for it may be an email account: managed %s", (managed) => {
    expect(told("web3", managed, { web3Usable: false })).toEqual(["Sign in again to continue.", "Sign in", 1, 0]);
  });

  it.each([true, false])("should connect the wallet of a web3 one, where the page can: managed %s", (managed) => {
    expect(told("web3", managed)).toEqual(["Selling Nacho Hat needs a web3 wallet.", "Connect a wallet", 0, 1]);
  });

  it("should offer a web3 one nothing where the page can't connect a wallet", () => {
    expect(told("web3", false, { connects: false })).toEqual(["Selling Nacho Hat needs a web3 wallet.", null, 0, 0]);
  });
});
