import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/inter.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { dclLogoUrl, NavBar, NavCreditsBalance, NavManaBalance, decentralandPublicNavSections } from "@dcl/one-ui";
import { sitesNavigationLabel } from "./sites-navigation-copy";
import layout from "./SitesLayout.module.css";
import styles from "./SitesTopBar.module.css";

document.body.style.margin = "0";

function Fixture() {
  const [signedIn, setSignedIn] = useState(true);
  const [short, setShort] = useState(false);
  const [french, setFrench] = useState(false);
  const { desktop, mobile } = decentralandPublicNavSections("explore", "/events", {
    marketplaceEligible: true,
    translateLabel: (label) => sitesNavigationLabel(french ? "fr" : "en", label),
  });
  return (
    <>
      <div data-site-layout="" className={layout.root}>
        <header data-site-layout-navigation="" aria-label="Decentraland" className={styles.root}>
          <NavBar
            icons={{ logo: <img src={dclLogoUrl} width={40} height={40} alt="" /> }}
            sections={desktop}
            mobileSections={mobile}
            {...(signedIn
              ? { account: { address: "0x0000000000000000000000000000000000000001", name: "Fixture" } }
              : { signIn: { href: "/login" } })}
            notifications={{ count: 3, onSelect() {} }}
            balanceAction={signedIn && (
              <div className={styles.balances} data-testid="balances">
                <NavCreditsBalance href="/shop/credits" label={short ? "30" : "1,250.5"} tooltip="Credits" data-balance="credits" />
                <div className={styles.mana}>
                  <NavManaBalance href="/account/wallets" network="ethereum" label={short ? "101.1" : "12,345.67"} tooltip="MANA on Ethereum" data-balance="ethereum" />
                  <NavManaBalance href="/account/wallets" network="polygon" label={short ? "101.1" : "8,901.23"} tooltip="MANA on Polygon" data-balance="polygon" />
                </div>
              </div>
            )}
          />
        </header>
      </div>
      <button type="button" id="toggle-balances" onClick={() => setShort(!short)}>Change balances</button>
      <button type="button" id="auth" onClick={() => setSignedIn(!signedIn)}>Toggle session</button>
      <button type="button" id="translate" onClick={() => setFrench(true)}>French</button>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
