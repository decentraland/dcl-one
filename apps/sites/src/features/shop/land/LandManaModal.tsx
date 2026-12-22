import { useEffect, useState } from "react";

import { Button, CheckboxLabel, Modal } from "@dcl/one-ui";
import illustration from "./assets/buy-land-with-mana.webp";
import styles from "./LandManaModal.module.css";

/** Where this browser remembers "Don't show this again". */
export const LAND_MANA_MODAL_KEY = "dcl-shop-land-mana-modal-dismissed";

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(LAND_MANA_MODAL_KEY) === "1";
  } catch {
    return false;
  }
}

function rememberDismissed(): void {
  try {
    window.localStorage.setItem(LAND_MANA_MODAL_KEY, "1");
  } catch {
    // A browser that refuses storage shows the dialog again next time.
  }
}

/**
 * "Buy LAND with MANA" (Figma `Land list · modal MANA`): opens on every visit to the LAND browse
 * until the visitor ticks "Don't show this again" and closes it. It opens after hydration, since only
 * the browser knows the choice.
 */
export default function LandManaModal() {
  const [open, setOpen] = useState(false);
  const [dontShow, setDontShow] = useState(false);
  useEffect(() => {
    if (!readDismissed()) setOpen(true);
  }, []);
  if (!open) return null;
  const close = () => {
    if (dontShow) rememberDismissed();
    setOpen(false);
  };
  return (
    <Modal
      className={styles.modal}
      title="Buy LAND with MANA"
      description="LAND can only be purchased with MANA, Decentraland's cryptocurrency. You can easily buy MANA using a credit or debit card, and it will be added directly to your Decentraland wallet."
      image={
        <span className={styles.art}>
          <img src={illustration} alt="" width={225} height={150} />
        </span>
      }
      closeButton={false}
      onClose={close}
      actions={
        <div className={styles.actions}>
          <Button size="lg" onClick={close}>
            Explore lands
          </Button>
          <CheckboxLabel className={styles.dontShow} label="Don’t show this again" checked={dontShow} onCheckedChange={setDontShow} />
        </div>
      }
    />
  );
}
