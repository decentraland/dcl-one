import "@dcl/one-ui/foundations/colors/colors.css";
import { createRoot } from "react-dom/client";
import { SectionSubnav, SiteLayout } from "@dcl/one-ui";
import layout from "@/features/components/chrome/SitesLayout.module.css";
import topBar from "@/features/components/chrome/SitesTopBar.module.css";
import "./shopchrome.css";

document.body.style.margin = "0";
const root = createRoot(document.getElementById("root")!);

Object.assign(window, {
  // The Shop's two pinned bars: the Sites top bar and the Shop's sub nav, in a site layout under the Shop's class
  // (ShopChrome's `shop-site`), or outside the Shop with `shop: false`.
  renderPage(shop: boolean) {
    root.render(
      <SiteLayout className={shop ? `${layout.root} shop-site` : layout.root} navigation={<header className={topBar.root} />}>
        <SectionSubnav className="shop-subnav" />
        <div style={{ height: 3000 }} />
      </SiteLayout>,
    );
  },
});
