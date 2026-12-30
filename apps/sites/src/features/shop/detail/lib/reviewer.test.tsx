// @vitest-environment jsdom
import "../../test-setup";
import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { fixtureHost } from "../../discovery/fixtures";
import { ReviewLoading } from "./reviewer";
import { BOOK } from "@shop/payment/fixtures";

it("closes a review whose code is still loading once someone else signs in, and leaves its opener's alone", () => {
  const onClose = vi.fn();
  const page = (host: ReturnType<typeof fixtureHost>) => (
    <ShopWalletProvider host={host}>
      <ReviewLoading openedBy={`web3:known:${BOOK.buyer.toLowerCase()}`} onClose={onClose} />
    </ShopWalletProvider>
  );
  const { rerender } = render(page(fixtureHost("web3")));
  rerender(page(fixtureHost("web3")));
  expect(onClose).not.toHaveBeenCalled();
  rerender(page(fixtureHost("web2")));
  expect(onClose).toHaveBeenCalledOnce();
});
