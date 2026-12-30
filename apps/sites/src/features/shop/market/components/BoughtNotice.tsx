// What My items says of the tokens bought here that its lists don't have yet, and a token's page of its own.
import { Alert, Button } from "@dcl/one-ui";

import type { Bought } from "../lib/arrivals";
import { forgetPurchases } from "../lib/confirmed-sales";
import styles from "./BoughtNotice.module.css";

const nameOf = ({ row }: Bought) => (row ? (row.nft.category === "ens" ? `${row.nft.name}.dcl.eth` : row.nft.name) : "Your purchase");
const namesOf = (bought: readonly Bought[]) => (bought.length === 1 ? nameOf(bought[0]!) : "What you just bought");

/** `shown`: those whose card is in the list. The others only say something once their purchase doesn't stand. */
export function BoughtNotice({ bought, shown, onAgain }: { bought: readonly Bought[]; shown: readonly Bought[]; onAgain: () => void }) {
  const failed = bought.filter(({ purchase }) => purchase.standing === "failed");
  const undone = bought.filter(({ purchase }) => purchase.standing === "undone");
  const late = shown.filter(({ purchase }) => purchase.late);
  if (failed.length + undone.length + shown.length === 0) return null;
  return (
    <div className={styles.notices}>
      {failed.length > 0 ? (
        <Alert
          tone="error"
          data-testid="bought-failed"
          control={
            <Button size="sm" variant="secondary" onClick={() => forgetPurchases(failed.map(({ purchase }) => purchase.id))}>
              Got it
            </Button>
          }
        >
          {failed.length === 1 && failed[0]!.row ? `Your purchase of ${nameOf(failed[0]!)}` : "Your purchase"} didn&apos;t go through after all, so it isn&apos;t in your items. You weren&apos;t charged the price.
        </Alert>
      ) : null}
      {undone.length > 0 ? (
        <Alert tone="info" data-testid="bought-undone">
          {undone.length === 1 && undone[0]!.row ? `Your purchase of ${nameOf(undone[0]!)}` : "Your purchase"} is being confirmed again. It will show here once it&apos;s done.
        </Alert>
      ) : null}
      {late.length > 0 ? (
        <Alert
          tone="info"
          data-testid="bought-late"
          control={
            <Button size="sm" variant="secondary" onClick={onAgain}>
              Check again
            </Button>
          }
        >
          {namesOf(late)} is yours, but it&apos;s taking longer than usual to get ready. You can sell or transfer it once that&apos;s done.
        </Alert>
      ) : shown.length > 0 ? (
        <Alert tone="info" data-testid="bought-note">
          {namesOf(shown)} is yours. It can take a few minutes before you can sell or transfer it.
        </Alert>
      ) : null}
    </div>
  );
}

/** On a token's page, in place of what others can do with it: its new owner can't do anything there yet. */
export const BoughtTokenNote = () => (
  <Alert tone="info" data-testid="token-bought">
    You bought this. It can take a few minutes before you can sell or transfer it.
  </Alert>
);
