import { useNavigate } from "react-router";

import { Button, GeneralMana, GeneralWarning } from "@dcl/one-ui";
import styles from "./LandManaNotice.module.css";

/** Where Buy MANA leads until the Shop sells MANA by card: the account's wallets. */
export const BUY_MANA_HREF = "/account/wallets";

/** Figma `mana-notice`: LAND is paid in MANA, with a way to get some. Above the LAND results, on the list and the map. */
export default function LandManaNotice({ className }: { className?: string }) {
  const navigate = useNavigate();
  return (
    <div className={[styles.root, className].filter(Boolean).join(" ")} role="note">
      <GeneralWarning size={20} className={styles.icon} aria-hidden="true" />
      <p className={styles.text}>LAND purchases require MANA. Don&apos;t have any? You can buy MANA with a credit or debit card.</p>
      <Button size="sm" variant="dark" className={styles.buy} startIcon={<GeneralMana size={16} aria-hidden="true" />} onClick={() => navigate(BUY_MANA_HREF)}>
        Buy MANA
      </Button>
    </div>
  );
}
