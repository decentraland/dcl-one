// LAND's map when it can't be read, for its browser test: the page with its notice, and the bar of the map's filters.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { catalogClient, ShopHarness } from "../discovery/fixtures";
import { LAND_MANA_MODAL_KEY } from "./LandManaModal";
import LandsPage from "./LandsPage";

document.body.style.margin = "0";
localStorage.setItem(LAND_MANA_MODAL_KEY, "1");
window.fetch = async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } });

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <ShopHarness session="web3" path="/shop/lands" entry="/shop/lands?isMap=true" client={catalogClient("ok", {})}>
      <LandsPage client={catalogClient("ok", {})} loadTiles={() => Promise.reject(new Error("the map is down"))} />
    </ShopHarness>
  </QueryClientProvider>,
);
