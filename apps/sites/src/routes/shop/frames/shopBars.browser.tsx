// The Shop's two pinned bars in a site layout: the Sites top bar and, in the Shop's frame, its tools row with the sub
// nav, over a catalogue with more filters than fit. `#6` has six tabs, `#signed-out` a visitor's three and one icon
// less, `#cart` four over the cart's columns, any other four. ShopBars.browser.test.ts measures them.
import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { createRoot } from "react-dom/client";
import { NavBar, ShopBrowseLayout, ShopNavigation, SiteLayout, type ShopNavTab } from "@dcl/one-ui";
import layout from "@/features/components/chrome/SitesLayout.module.css";
import topBar from "@/features/components/chrome/SitesTopBar.module.css";
import "./shoptheme.css";
import "./shopchrome.css";
import "@/features/shop/checkout/cartpage.css";

const signedOut = location.hash === "#signed-out";
const TABS = signedOut ? ["Overview", "Collectibles", "My items"] : ["Overview", "Collectibles", "LAND", "My items", "Holidays", "My store"].slice(0, Number(location.hash.slice(1)) || 4);
const tabs = TABS.map((label, i) => ({ id: `tab-${i}`, label, href: `/shop/${i}` })) as unknown as ShopNavTab[];
const tool = { width: 40, height: 40, flex: "none" };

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
        <ShopNavigation tabs={tabs} active={tabs[1]!.id} iap={false} set="shop" label="Shop sections" Link={(props) => <a {...(props as object)} />} search={<div className="shop-search" style={{ height: 40 }} />}>
          <div className="shop-subnav__credits" style={{ width: 140, height: 40 }} />
          <div className="shop-subnav__icon" style={tool} />
          <div className="shop-subnav__icon" style={tool} />
          {signedOut ? null : <div className="shop-subnav__icon" style={tool} />}
        </ShopNavigation>
      </div>
      {location.hash === "#cart" ? (
        <div className="shop-cart__body">
          <div style={{ height: 3000 }} />
          <aside className="shop-cart__side">
            <h2 className="shop-cart__subtitle">Purchase Summary</h2>
            <div style={{ height: 2000, flex: "none" }} />
            <button type="button">Checkout</button>
          </aside>
        </div>
      ) : (
        <ShopBrowseLayout open={false} onClose={() => {}} sidebar={<div style={{ height: 2000 }}><button type="button">Shop All</button></div>}>
          <div style={{ height: 3000 }} />
        </ShopBrowseLayout>
      )}
    </div>
  </SiteLayout>,
);
