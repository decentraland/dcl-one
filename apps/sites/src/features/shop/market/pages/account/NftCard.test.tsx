// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { AccountNft } from "@shop/market/lib/accountInventory";
import { ShopHarness } from "../../../discovery/fixtures";
import NftCard from "./NftCard";

const parcel = (rental: { id: string; status: string } | null): AccountNft => ({
  id: "parcel-1",
  contractAddress: "0xf87e31492faf9a91b02ee0deaad50d51d56d5d4d",
  tokenId: "1",
  itemId: null,
  name: "Parcel 10,20",
  category: "parcel",
  image: "",
  network: "ETHEREUM",
  chainId: 1,
  isOnSale: false,
  openRentalId: rental?.id ?? null,
  rentalStatus: rental?.status ?? null,
  gender: null,
  isSmart: false,
  parcel: { x: "10", y: "20" },
});

const draw = (asset: AccountNft) =>
  render(
    <ShopHarness entry="/shop/accounts/0x0000000000000000000000000000000000000001" session="web3">
      <NftCard asset={asset} />
    </ShopHarness>,
  );

describe("an account's LAND card", () => {
  it("says Rented once while a tenant holds the parcel, never Listed for rent too", () => {
    draw(parcel({ id: "rental-1", status: "executed" }));
    expect(screen.getAllByText("Rented")).toHaveLength(1);
    expect(screen.queryByText("Listed for rent")).toBeNull();
  });

  it("says Listed for rent once while the rental is open, never Rented too", () => {
    draw(parcel({ id: "rental-1", status: "open" }));
    expect(screen.getAllByText("Listed for rent")).toHaveLength(1);
    expect(screen.queryByText("Rented")).toBeNull();
  });

  it("keeps the parcel's coordinates as a badge and NOT FOR SALE when it has no rental", () => {
    draw(parcel(null));
    expect(screen.getByText("10,20")).toBeInTheDocument();
    expect(screen.getByTestId("card-nfs")).toBeInTheDocument();
  });
});
