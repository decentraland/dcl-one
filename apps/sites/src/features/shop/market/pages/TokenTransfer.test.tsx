// @vitest-environment jsdom
import "../../test-setup";

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { COLLECTION, RESELLER, ShopHarness, TOKEN_ID, defaultAnswers, fixtureHost, tokenNft } from "../../discovery/fixtures";
import { ItemDetailRoute } from "../../detail/ItemDetail";
import TokenTransfer from "./TokenTransfer";

// The dialog itself has its own tests: here it only closes, as it does once a transfer is shown done.
vi.mock("../components/TransferDialog", () => ({
  TransferDialog: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      Close the transfer
    </button>
  ),
}));

describe("when the transfer of a token its owner was sending closes", () => {
  it("should read again who holds the token, on the token's page it lands on, and show it as no longer theirs", async () => {
    const nfts = defaultAnswers()["/v1/nfts"]!;
    let given = false;
    const ownerReads: string[] = [];
    const overrides = {
      "/v1/nfts": (url: URL) => {
        if (!url.searchParams.get("tokenId")) return nfts(url);
        const owner = url.searchParams.get("owner");
        if (owner) ownerReads.push(owner);
        // The transfer went while the dialog was open: the token is the recipient's now.
        if (given) return owner ? { data: [], total: 0 } : { data: [tokenNft("0x00000000000000000000000000000000000000b0", false)], total: 1 };
        return { data: [tokenNft(RESELLER, false)], total: 1 };
      },
    };
    render(
      <ShopHarness path="*" entry={`/shop/token/${COLLECTION}/${TOKEN_ID}/transfer`} session="web2" host={fixtureHost("web2", RESELLER)} overrides={overrides}>
        <Routes>
          <Route path="/shop/token/:contractAddress/:tokenId/transfer" element={<TokenTransfer />} />
          <Route path="/shop/token/:contractAddress/:tokenId" element={<ItemDetailRoute />} />
        </Routes>
      </ShopHarness>,
    );
    // Under the dialog, the token's page shows it as the account's.
    const manage = await screen.findByTestId("manage-actions");
    expect(manage.textContent).toContain("You own this");
    const before = ownerReads.length;
    expect(before).toBeGreaterThan(0);
    given = true;
    fireEvent.click(screen.getByRole("button", { name: "Close the transfer" }));
    await waitFor(() => expect(ownerReads.length).toBeGreaterThan(before));
    expect(ownerReads.at(-1)).toBe(RESELLER.toLowerCase());
    expect(screen.queryByRole("button", { name: "Close the transfer" })).toBeNull();
    await waitFor(() => expect(screen.queryByText("You own this")).toBeNull());
    const after = screen.queryByTestId("manage-actions");
    if (after) expect(within(after).queryByTestId("owner-transfer")).toBeNull();
  });
});
