// The two actions of a seller dialog's footer (Cancel, then the action), as the Shop's purchase modal draws them: side
// by side and the same width, and stacked on a phone with the action on top, where a half-width button cannot hold
// labels such as "Review discount" or "Publishing…" with its padding.

import type { ReactNode } from "react";
import styles from "./SellerForms.module.css";

export function ModalActions({ children }: { children: ReactNode }) {
  return <div className={styles.actions}>{children}</div>;
}
