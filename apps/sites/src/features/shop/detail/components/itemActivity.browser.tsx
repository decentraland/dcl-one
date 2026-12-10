// The item page's activity block (Figma pdp-activity) with a fixed answer for each tab: nine listings, seven owners, no
// offers, one block a tab. Its browser test measures the blocks against Figma's sizes.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/foundations/typography/inter.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { setShopClient } from "@shop/api/document-client";
import { primeShopQuery } from "@shop/discovery/queryCache";
import type { UnifiedListing } from "@shop/discovery/api";
import { catalogClient } from "../../discovery/fixtures";
import ItemActivity, { type ActivityTab } from "./ItemActivity";

const COLLECTION = "0x00000000000000000000000000000000000c0113";
const SELLER = "0x00000000000000000000000000000000000a11ce";
const avatar = "data:image/svg+xml;utf8," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><rect width='24' height='24' fill='#ff4bed'/><circle cx='12' cy='10' r='5' fill='#f6c9a8'/></svg>");
primeShopQuery(["profiles", SELLER], { [SELLER]: { name: "MAMATRAX", picture: avatar, claimed: true } });

const listing = (i: number): UnifiedListing =>
  ({ tradeId: `t-${i}`, tokenId: String(100 + i), issuedId: "1", seller: SELLER, manaWei: "15000000000000000000", priceCredits: 0, listingType: "secondary", contractAddress: COLLECTION, chainId: 137 }) as unknown as UnifiedListing;
const owners = Array.from({ length: 7 }, (_, i) => ({ tokenId: String(1000 + i), issuedId: "1", ownerId: SELLER }));

setShopClient(
  catalogClient("ok", {
    "/v1/owners": (url: URL) => {
      const skip = Number(url.searchParams.get("skip") ?? 0);
      return { data: owners.slice(skip, skip + 5), total: owners.length };
    },
    "/v1/bids": () => ({ results: [], total: 0 }),
  }),
);

function Block({ initial }: { initial: ActivityTab }) {
  const [tab, setTab] = useState<ActivityTab>(initial);
  return (
    <div id={`frame-${initial}`} style={{ background: "#43404a", fontFamily: "Inter, sans-serif", marginBottom: 40 }}>
      <ItemActivity
        contractAddress={COLLECTION}
        itemId="7"
        resales={Array.from({ length: 9 }, (_, i) => listing(i))}
        classic={[]}
        network="polygon"
        viewer={null}
        bidHref="/shop/item/x/7/bid"
        tab={tab}
        onTab={setTab}
      />
    </div>
  );
}

/** The three tabs, one block each, at the viewport's width (1200px on desktop). */
function Host() {
  return (
    <div style={{ maxWidth: 1200 }}>
      <Block initial="listings" />
      <Block initial="owners" />
      <Block initial="offers" />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <MemoryRouter>
    <Host />
  </MemoryRouter>,
);
