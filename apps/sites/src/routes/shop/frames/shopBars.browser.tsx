// The Shop's two pinned bars in a site layout: the Sites top bar and, in the Shop's frame, its tools row with the sub
// nav. ShopBars.browser.test.ts measures them.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import { createRoot } from "react-dom/client";
import { NavBar, SectionSubnav, SiteLayout } from "@dcl/one-ui";
import layout from "@/features/components/chrome/SitesLayout.module.css";
import topBar from "@/features/components/chrome/SitesTopBar.module.css";
import "./shoptheme.css";
import "./shopchrome.css";

document.body.style.margin = "0";
createRoot(document.getElementById("root")!).render(
  <SiteLayout
    className={layout.root}
    navigation={
      <header className={topBar.root}>
        <NavBar sections={[{ label: "Shop", href: "/shop" }]} signIn={{ href: "/login" }} />
      </header>
    }
  >
    <div className="cs shop-chrome">
      <div className="cs__tools">
        <SectionSubnav className="shop-subnav" />
      </div>
      <div style={{ height: 3000 }} />
    </div>
  </SiteLayout>,
);
