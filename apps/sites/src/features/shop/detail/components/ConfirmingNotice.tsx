
import { Button } from "@dcl/one-ui";
import type { ChainId } from "@shop/model/chain";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { APPROVAL_STILL_PENDING, SALE_STILL_PENDING, type PurchaseFailure } from "../../market/lib/tx";

export type Confirming = Extract<PurchaseFailure, { kind: "pending" | "approval-pending" }>;

export default function ConfirmingNotice({ outcome, chainId, onClose }: { outcome: Confirming; chainId: ChainId; onClose(): void }) {
  const href = explorerTxUrl(chainId, outcome.txHash);
  return (
    <>
      <p role="status">{outcome.kind === "pending" ? SALE_STILL_PENDING : APPROVAL_STILL_PENDING}</p>
      {href ? (
        <p>
          <a href={href} target="_blank" rel="noreferrer">
            View transaction
          </a>
        </p>
      ) : null}
      <Button size="md" onClick={onClose}>Close</Button>
    </>
  );
}
