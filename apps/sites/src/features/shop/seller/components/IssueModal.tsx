// from: shop@94584a5c:app/src/components/IssueModal/IssueModal.tsx, app/src/lib/issue.ts
// Issue copies: the creator mints fresh copies of their published item to one or more addresses, up to the
// remaining supply, in one gasless batch. The rows are checked before any prompt.

import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Alert, Button, FieldError, GeneralVerified, InputWebCreatorTools, Modal } from "@dcl/one-ui";
import type { ChainId } from "@shop/model/chain";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { useRelaysOnly, useShopProvider, useSignsInApp, useWalletBlock, useWrite, WriteStatus } from "../../market/components/kit";
import type { PublishableItem } from "@shop/market/collections";
import { isIssueValid, isValidIssueAddress, totalToIssue, type IssueEntry } from "@shop/market/issueBatch";
import { EarlierMayRunError, failureFor, isTxPending, OutcomeUnknownError } from "../../market/lib/tx";
import { issueTokens, SupplyError, unconfirmedBatch } from "../lib/issue";
import { settlementChainId } from "@/data/lib/shop/checkout/chain/config";
import { t } from "@shop/discovery/intl";
import styles from "./SellerForms.module.css";

/** An earlier batch of the collection is the one in doubt, and only that same one goes again: at the nonce it signed, so at most one of the two runs while the first is open. */
const EARLIER_BATCH = "We couldn't confirm an earlier batch of copies from this collection, so nothing was sent now. It may still go through, so check if those copies arrived before you try again. For now, you can only send that same batch, with the same addresses and amounts.";

/** Over the form that batch fills in, before anything is pressed. */
const FILLED_IN = "We couldn't confirm your last batch of copies, so it's filled in here. It may still go through, so check if those copies arrived before you send it again.";

/** The issue dialog, the Shop's purchase modal: the recipients in its body, Cancel and Issue in its actions. */
export function IssueModal({
  item,
  chainId = settlementChainId(),
  initialRecipients,
  onIssued,
  onClose,
}: {
  item: PublishableItem;
  chainId?: ChainId;
  /** One copy each, as the store's "reward your top owners" hands them over; the rows stay editable. */
  initialRecipients?: string[];
  onIssued?: () => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  // Issued through the relay: an email account's in-app signer issues them too, and never sends them itself.
  const provider = useShopProvider({ managed: true });
  const block = useWalletBlock("Issuing copies", { managed: true });
  const inApp = useSignsInApp();
  const relayOnly = useRelaysOnly();
  const { account } = useShopWallet();
  const formId = useId();
  // Read once, as it opens.
  const openBatch = () => (account ? unconfirmedBatch({ account, contractAddress: item.contractAddress, chainId, itemId: item.blockchainItemId }) : null);
  const [unconfirmed] = useState(openBatch);
  const [rows, setRows] = useState<IssueEntry[]>(() => unconfirmed ?? (initialRecipients?.length ? initialRecipients.map((address) => ({ address, amount: 1 })) : [{ address: "", amount: 1 }]));
  const write = useWrite(false, { flow: "issue_copies", chainId });
  const total = totalToIssue(rows);
  // It may still mint: issuing again could mint the copies twice.
  const earlier = write.state.kind === "failed" && write.state.error instanceof EarlierMayRunError && !write.state.error.refused;
  const uncertain = write.state.kind === "failed" && !earlier && (failureFor(write.state.error, relayOnly) instanceof OutcomeUnknownError || isTxPending(write.state.error));
  // The chain's own count, read as it was refused: the catalogue may take longer to say so.
  const short = write.state.kind === "failed" && write.state.error instanceof SupplyError ? write.state.error : null;
  const [counted, setCounted] = useState(Infinity);
  const left = Math.min(item.remainingSupply, counted);
  const valid = !uncertain && isIssueValid(rows, left);
  const subtitle = `“${item.name}” · ${left.toLocaleString("en-US")} left to issue`;

  function issue() {
    if (!provider) return;
    void write.run(inApp ? "Issuing the copies…" : "Confirm in your wallet (no gas needed)…", "Issued.", async (_progress, review) => {
      const hash = await issueTokens({ provider, review, account: account ?? undefined, contractAddress: item.contractAddress, chainId, entries: rows, itemId: item.blockchainItemId }).catch((e: unknown) => {
        // The form shows how many are left.
        if (e instanceof SupplyError) {
          if (e.left !== undefined) setCounted(e.left);
          void qc.invalidateQueries({ queryKey: ["store-catalogue"] });
        }
        // Once that batch is over it may have issued its copies: the rows it filled in don't stay for a second one.
        if (unconfirmed && rows === unconfirmed && !openBatch()) setRows([{ address: "", amount: 1 }]);
        throw e;
      });
      onIssued?.();
      await qc.invalidateQueries({ queryKey: ["store-catalogue"] });
      return hash;
    });
  }

  // A wallet that changes mid-write keeps the dialog open on the write's progress: closing it would end the write.
  if (block || !provider)
    return (
      <Modal layout="purchase" title={t("myStore.issueCopies")} subtitle={subtitle} dismissible={!write.busy} closeButton={!write.busy} closeOnBackdrop={false} onClose={onClose}>
        {block}
        {write.busy ? <WriteStatus state={write.state} /> : null}
      </Modal>
    );
  if (write.state.kind === "done")
    return (
      <Modal
        layout="purchase"
        title="Copies issued"
        titleIcon={<GeneralVerified size={32} />}
        onClose={onClose}
        actions={
          <Button size="lg" viewport="responsive" onClick={onClose}>
            Close
          </Button>
        }
      >
        <p className={styles.lead} role="status" data-testid="shop-issue-done">
          Issued {total} {total === 1 ? "copy" : "copies"} of “{item.name}”.
        </p>
      </Modal>
    );
  return (
    <Modal
      layout="purchase"
      title={t("myStore.issueCopies")}
      subtitle={subtitle}
      dismissible={!write.busy}
      closeButton={!write.busy}
      closeOnBackdrop={false}
      onClose={onClose}
      actions={
        <>
          <Button size="lg" viewport="responsive" variant="secondary" onClick={onClose} disabled={write.busy}>
            Cancel
          </Button>
          <Button size="lg" viewport="responsive" type="submit" form={formId} disabled={!valid || write.busy}>
            {write.busy ? "Issuing…" : "Issue"}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.body}
        aria-label={`Issue copies of ${item.name}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || write.busy) return;
          issue();
        }}
      >
        <p className={styles.lead}>Send fresh copies of “{item.name}” to any address, in one batch with no gas.</p>
        {rows.map((row, i) => (
          <div className={styles.recipient} key={i} role="group" aria-label={`Recipient ${i + 1}`}>
            <InputWebCreatorTools
              label="Address"
              value={row.address}
              placeholder="0x…"
              error={row.address.trim() && !isValidIssueAddress(row.address) ? "Enter a valid address (0x…)." : undefined}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, address: e.target.value } : r)))}
              disabled={write.busy}
            />
            <InputWebCreatorTools
              label="Amount"
              type="number"
              min={1}
              value={row.amount}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, amount: Number(e.target.value) } : r)))}
              disabled={write.busy}
            />
            {rows.length > 1 ? (
              <Button className={styles.recipientRemove} size="sm" variant="text" onClick={() => setRows(rows.filter((_, j) => j !== i))} disabled={write.busy}>
                Remove recipient
              </Button>
            ) : null}
          </div>
        ))}
        <div className={styles.row}>
          <Button size="sm" variant="secondary" onClick={() => setRows([...rows, { address: "", amount: 1 }])} disabled={write.busy}>
            Add recipient
          </Button>
          <span className={styles.note}>
            {total} {total === 1 ? "copy" : "copies"} to issue
          </span>
        </div>
        {total > left && !short ? <FieldError>{`You can issue at most ${left} more copies of this item.`}</FieldError> : null}
        {earlier ? (
          <Alert tone="warning" role="alert">
            {EARLIER_BATCH}
          </Alert>
        ) : write.state.kind === "idle" && unconfirmed && rows === unconfirmed ? (
          <Alert tone="warning">{FILLED_IN}</Alert>
        ) : (
          <WriteStatus state={write.state} />
        )}
      </form>
    </Modal>
  );
}
