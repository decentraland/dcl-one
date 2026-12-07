import { useNavigate } from "react-router";

import { Button, GeneralMana } from "@dcl/one-ui";
import styles from "./LandManaNotice.module.css";

/** Where Buy MANA leads until the Shop sells MANA by card: the account's wallets. */
export const BUY_MANA_HREF = "/account/wallets";

/** Figma `banner` (LAND, Design System | Web 3806:90068): LAND is paid in MANA, with a way to get some. Above the LAND results, on the list and the map. */
export default function LandManaNotice({ className }: { className?: string }) {
  const navigate = useNavigate();
  return (
    <div className={[styles.root, className].filter(Boolean).join(" ")} role="note">
      <span className={styles.chip} aria-hidden="true">
        <GeneralMana size={16} />
      </span>
      <p className={styles.text}>
        <strong>LAND purchases require MANA.</strong> Don&apos;t have any? You can buy MANA with a credit or debit card.
      </p>
      <Button size="md" variant="secondary" className={styles.buy} startIcon={<GeneralMana size={20} aria-hidden="true" />} onClick={() => navigate(BUY_MANA_HREF)}>
        Buy MANA
      </Button>
    </div>
  );
}
