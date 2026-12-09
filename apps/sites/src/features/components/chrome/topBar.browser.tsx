import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import { createRoot } from "react-dom/client";
import { NavBar, NavCreditsBalance, NavManaBalance } from "@dcl/one-ui";
import styles from "./SitesTopBar.module.css";

document.body.style.margin = "0";

// The signed-in bar as SitesTopBar composes it, with the widest balances a web3 wallet shows: Credits, then MANA on
// Ethereum and on Polygon.
createRoot(document.getElementById("root")!).render(
  <header aria-label="Decentraland" className={styles.root}>
    <NavBar
      sections={[{ label: "Discover", href: "/discover" }]}
      mobileSections={[{ label: "Discover", href: "/discover" }]}
      account={{ address: "0x0000000000000000000000000000000000000001", name: "Fixture" }}
      notifications={{ count: 3, onSelect() {} }}
      balanceAction={
        <div className={styles.balances} data-testid="balances">
          <NavCreditsBalance href="/shop/credits" label="1,250.5" />
          <div className={styles.mana}>
            <NavManaBalance href="/account/wallets" network="ethereum" label="12,345.67" />
            <NavManaBalance href="/account/wallets" network="polygon" label="8,901.23" />
          </div>
        </div>
      }
    />
  </header>,
);
