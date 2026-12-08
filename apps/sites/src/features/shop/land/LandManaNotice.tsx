import { useState } from "react";
import { useNavigate } from "react-router";

import { Button, GeneralMana } from "@dcl/one-ui";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import BuyManaModal from "../mana/BuyManaModal";
import { useBuyManaByCard } from "../mana/useBuyManaByCard";
import styles from "./LandManaNotice.module.css";

/** Where Buy MANA leads when the card dialog can't open (signed out, or a node that doesn't sell MANA by card). */
export const BUY_MANA_HREF = "/account/wallets";

/**
 * Figma `banner` (LAND, Design System | Web 3806:90068): LAND is paid in MANA, with a way to get some. Above the LAND
 * results, on the list and the map. Buy MANA opens the card dialog on Ethereum, where LAND is priced; without it, the
 * account's wallets.
 */
export default function LandManaNotice({ className }: { className?: string }) {
  const navigate = useNavigate();
  const { account } = useShopWallet();
  const byCard = useBuyManaByCard();
  const [buying, setBuying] = useState(false);
  return (
    <div className={[styles.root, className].filter(Boolean).join(" ")} role="note">
      <span className={styles.chip} aria-hidden="true">
        <GeneralMana size={16} />
      </span>
      <p className={styles.text}>
        <strong>LAND purchases require MANA.</strong> Don&apos;t have any? You can buy MANA with a credit or debit card.
      </p>
      <Button
        size="md"
        variant="secondary"
        className={styles.buy}
        startIcon={<GeneralMana size={20} aria-hidden="true" />}
        onClick={() => (account && byCard === "on" ? setBuying(true) : navigate(BUY_MANA_HREF))}
      >
        Buy MANA
      </Button>
      {buying && account ? (
        <BuyManaModal
          account={account}
          network="ethereum"
          onClose={() => setBuying(false)}
          onViewBalance={() => navigate(BUY_MANA_HREF)}
        />
      ) : null}
    </div>
  );
}
