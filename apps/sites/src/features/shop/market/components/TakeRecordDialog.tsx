// The owner of a NAME takes over its ENS record from whoever controls it, who decides where the NAME points until then: a
// used NAME comes without it. One transaction on Ethereum, from the owner's wallet or, for an email account, from its own
// address.
import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Alert, GeneralVerified, ShopEthereumNotice, type ShopEthereumItem, type ShopEthereumNameRecord } from "@dcl/one-ui";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { friendlyError } from "@shop/checkout/lib/errors";
import { nameRegistrarOn } from "@shop/land/contracts";
import { isEthereumChain } from "@shop/market/lib/sendIntent";
import { chainLabel, type ChainId } from "@shop/model/chain";
import { registrarAbi } from "@shop/names/name";
import { DialogBody, DialogButton, DialogCtas, DialogLinkButton, DialogNote, DialogShell, ErrorBody, ProcessingBody, useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { useNameRecord } from "../../detail/lib/useNameRecord";
import { useEthereumByEmail } from "../ethereum/capability";
import type { EthereumPurchaseEnv } from "../ethereum/useEthereumPurchase";
import type { EthereumPurchase } from "../ethereum/venue";
import { declined, isTxPending, isTxReverted, sendCall, waitForReceipt, WalletAccountChangedError, type WaitOptions } from "../lib/tx";
import { noFundsForFee, OutcomeUnknownError, watchSends } from "../purchase/outcome";
import { useEthereumAfterSignIn, useWalletAccount } from "../signerAway";
import { useShopProvider } from "./kit";
import { BlockedBody, TokenAsset, TokenDoneBody, useSignerBlock, useSignInBlock, type Block } from "./tokenDialog";
import { useEthereumAction } from "./useEthereumAction";

type Token = { chainId: number; contractAddress: string; tokenId: string };

const TEST_ID = "shop-take-record";
/** What a try that didn't go through leaves, as it was read since. */
const LEAVES: Record<ShopEthereumNameRecord, string> = { open: "The NAME is still yours, but another account decides where it points.", unread: "We couldn't check who decides where it points.", taken: "", reading: "" };

/** The action that takes the record of `token` over for `account`, the same object while they are. */
export function useTakeRecord(token: Token, account: string | null, item: ShopEthereumItem): EthereumPurchase | null {
  const { chainId, contractAddress, tokenId } = token;
  return useMemo(() => {
    if (!account || !isEthereumChain(chainId)) return null;
    return { kind: "action", chainId, action: { name: "takeRecord", args: { owner: account.toLowerCase(), token: { contract: contractAddress.toLowerCase(), tokenId: BigInt(tokenId) } } }, item };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- what the item says is only shown
  }, [account, chainId, contractAddress, tokenId]);
}

/** The NAME alone, as the shared card draws it: `item.name` is whole, "juanito.dcl.eth". */
const card = (item: ShopEthereumItem) => <TokenAsset token={{ category: "ens", name: item.name.replace(/\.dcl\.eth$/, ""), image: "" }} />;
const titleOf = (item: ShopEthereumItem) => `Take over the ENS record of ${item.name}`;

function Shell({ item, busy = false, phase, status = "", title, onClose, children }: { item: ShopEthereumItem; busy?: boolean; phase: string; status?: string; title?: string; onClose(): void; children: ReactNode }) {
  return (
    <DialogShell title={title ?? titleOf(item)} titleIcon={phase === "done" ? <GeneralVerified size={32} /> : undefined} subject={item.name} testId={TEST_ID} busy={busy} onClose={onClose} phase={phase} status={status}>
      {children}
    </DialogShell>
  );
}

/** `byWallet`: it is sent from a wallet, which shows the fee itself. */
function Review({ item, fee, byWallet = false, ready, onConfirm, onClose, busy = false }: { item: ShopEthereumItem; fee?: ReactNode; byWallet?: boolean; ready: boolean; onConfirm(): void; onClose(): void; busy?: boolean }) {
  return (
    <Shell item={item} phase="review" busy={busy} onClose={onClose}>
      <DialogBody testId={`${TEST_ID}-confirm`}>
        {card(item)}
        <DialogNote>You&apos;ll decide where the NAME points. It takes one transaction on Ethereum{byWallet ? ", and your wallet pays the network fee" : ""}.</DialogNote>
        {fee}
        <DialogCtas stack>
          <DialogButton variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </DialogButton>
          <DialogButton variant="primary" onClick={onConfirm} disabled={!ready}>
            Confirm
          </DialogButton>
        </DialogCtas>
      </DialogBody>
    </Shell>
  );
}

function Taken({ item, txUrl, onClose }: { item: ShopEthereumItem; txUrl: string | null; onClose(): void }) {
  const text = `You now decide where ${item.name} points.`;
  return (
    <Shell item={item} phase="done" title="ENS record taken over" status={text} onClose={onClose}>
      <TokenDoneBody testId={`${TEST_ID}-done`} text={text}>
        <DialogCtas stack>
          {txUrl ? (
            <DialogLinkButton variant="secondary" href={txUrl} target="_blank" rel="noreferrer">
              View transaction
            </DialogLinkButton>
          ) : null}
          <DialogButton variant="primary" onClick={onClose}>
            Done
          </DialogButton>
        </DialogCtas>
      </TokenDoneBody>
    </Shell>
  );
}

function Blocked({ item, block, onClose }: { item: ShopEthereumItem; block: Block; onClose(): void }) {
  return (
    <Shell item={item} phase="review" onClose={onClose}>
      <BlockedBody asset={card(item)} block={block} onClose={onClose} testId={`${TEST_ID}-blocked`} />
    </Shell>
  );
}

type DialogProps = { token: Token; item: ShopEthereumItem; account: string | null; onClose(): void; env?: EthereumPurchaseEnv };

/** An email account that can't send on Ethereum now: it signs in again, or it isn't offered. */
function CantSend({ item, onClose }: Pick<DialogProps, "item" | "onClose">) {
  const later = useEthereumAfterSignIn();
  const signIn = useSignInBlock();
  return later ? <Blocked item={item} block={signIn} onClose={onClose} /> : <ShopEthereumNotice reason="off" onClose={onClose} />;
}

/** From an email account's own address (`market/ethereum`'s `takeRecord`), from when it can send: until then nothing of it is read. */
export function TakeRecordByEmail(props: DialogProps) {
  const capable = useEthereumByEmail();
  const [starts, setStarts] = useState(capable);
  if (capable && !starts) setStarts(true);
  return starts ? <SendTakeRecord {...props} capable={capable} /> : <CantSend item={props.item} onClose={props.onClose} />;
}

/** It opens with the sender here, so what an earlier one left in the page's store is read again first. */
function SendTakeRecord({ token, item, account, onClose, env, capable }: DialogProps & { capable: boolean }) {
  const purchase = useTakeRecord(token, account, item);
  const reviewed = useMemo(() => (purchase ? { purchase } : null), [purchase]);
  const { record, check, took } = useNameRecord(token, account);
  const { view, done, close, screen, fee, ready } = useEthereumAction({ reviewed, account, purpose: "take-record", done: "record-taken", feeTestId: `${TEST_ID}-fee`, onClose, env, retries: true, record });
  const failed = view.send?.kind === "failed";
  // The first render still holds how that one ended: it says nothing of the record now.
  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => setOpened(true), []);
  useEffect(() => {
    if (!opened) return;
    if (failed) check();
    if (done) took();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it ends
  }, [opened, failed, done]);
  if (done) return <Taken item={item} txUrl={view.txUrl} onClose={close} />;
  if (screen) return screen;
  if (!capable) return <CantSend item={item} onClose={onClose} />;
  return <Review item={item} fee={fee} ready={ready} busy={view.busy} onConfirm={() => void view.confirm()} onClose={close} />;
}

type Phase = { kind: "review" } | { kind: "working"; sent: boolean } | { kind: "pending"; txHash: string } | { kind: "unknown" } | { kind: "error"; message: string } | { kind: "done"; txHash: string };

/** From the owner's own wallet, which shows the fee. */
function TakeRecordByWallet({ token, item, account, onClose, wait }: DialogProps & { wait?: WaitOptions }) {
  const provider = useShopProvider({ managed: false });
  const chainId = token.chainId as ChainId;
  const block = useSignerBlock({ what: "Taking over the ENS record", managed: false, sendsOn: chainId });
  const attempts = useReviewAttempts();
  const { record, check, took } = useNameRecord(token, account);
  const [phase, setPhase] = useState<Phase>({ kind: "review" });
  const busy = phase.kind === "working";
  useLeaveHold(busy);
  const confirm = async () => {
    const registrar = nameRegistrarOn(token.chainId, token.contractAddress);
    if (!provider || !account || block || busy || !registrar) return;
    setPhase({ kind: "working", sent: false });
    const watched = watchSends(provider);
    let sent: string | null = null;
    try {
      const owner = account.toLowerCase();
      sent = await sendCall(watched.provider, { review: attempts.begin(), chainId, to: registrar, abi: registrarAbi, functionName: "reclaim", args: [BigInt(token.tokenId), owner], account: owner }).catch((e: unknown) => {
        throw watched.outcome(e);
      });
      setPhase({ kind: "working", sent: true });
      await waitForReceipt(chainId, sent, "The transaction", wait);
      setPhase({ kind: "done", txHash: sent });
      took();
    } catch (e) {
      check();
      if (isTxReverted(e)) return setPhase({ kind: "error", message: "On Ethereum the fee is paid even when a step fails." });
      if (sent !== null || isTxPending(e)) return setPhase({ kind: "pending", txHash: sent ?? (e as { txHash: string }).txHash });
      if (e instanceof OutcomeUnknownError) return setPhase({ kind: "unknown" });
      const why = declined(e)
        ? "The request was cancelled."
        : e instanceof WalletAccountChangedError
          ? "Your wallet switched to another account, so nothing was sent. Switch back and try again."
          : noFundsForFee(e)
            ? "You don't have enough ETH for the network fee. Nothing was sent."
            : friendlyError(e, "Nothing was sent. Try again in a moment.");
      setPhase({ kind: "error", message: why });
    }
  };
  const network = chainLabel(chainId);
  if (phase.kind === "done") return <Taken item={item} txUrl={explorerTxUrl(chainId, phase.txHash)} onClose={onClose} />;
  if (phase.kind === "working") {
    const text = phase.sent ? "Taking over the ENS record…" : "Confirm the transaction in your wallet…";
    return (
      <Shell item={item} phase="working" title="Taking over the ENS record" busy status={text} onClose={onClose}>
        <ProcessingBody text={text} />
      </Shell>
    );
  }
  if (phase.kind === "pending" || phase.kind === "unknown") {
    const url = phase.kind === "pending" ? explorerTxUrl(chainId, phase.txHash) : null;
    const text = phase.kind === "pending" ? `The transaction was sent, and ${network} hasn't confirmed it yet. Check it before you try again.` : "We couldn't tell whether the transaction went out. Check your wallet's activity before you try again.";
    return (
      <Shell item={item} phase={phase.kind} title={phase.kind === "pending" ? "Still confirming" : "Check your wallet"} status={text} onClose={onClose}>
        <DialogBody testId={`${TEST_ID}-${phase.kind}`}>
          {/* The dialog's own status says it aloud. */}
          <Alert tone="warning" role="note">
            {text}
          </Alert>
          <DialogCtas stack>
            {url ? (
              <DialogLinkButton variant="secondary" href={url} target="_blank" rel="noreferrer">
                View transaction
              </DialogLinkButton>
            ) : null}
            <DialogButton variant="primary" onClick={onClose}>
              Close
            </DialogButton>
          </DialogCtas>
        </DialogBody>
      </Shell>
    );
  }
  if (phase.kind === "error")
    return (
      <Shell item={item} phase="error" title="Oops! Something went wrong" onClose={onClose}>
        <ErrorBody headline="The ENS record wasn't taken over." message={[LEAVES[record], phase.message].filter(Boolean).join(" ")} onClose={onClose} onRetry={() => setPhase({ kind: "review" })} />
      </Shell>
    );
  if (block) return <Blocked item={item} block={block} onClose={onClose} />;
  return <Review item={item} byWallet ready onConfirm={() => void confirm()} onClose={onClose} />;
}

/** Who opened it. */
export type TakeRecordOpener = { account: string; byWallet: boolean };
export type TakeRecordDialogProps = { token: Token; item: ShopEthereumItem; opener: TakeRecordOpener; onClose(): void; wait?: WaitOptions; env?: EthereumPurchaseEnv };

/** Over the NAME's page, for its owner, while it is who opened it: any other account, or way to sign in, closes it. */
export default function TakeRecordDialog({ token, item, opener, onClose, wait, env }: TakeRecordDialogProps) {
  const { account } = useShopWallet();
  const byWallet = useWalletAccount();
  const own = account === opener.account && byWallet === opener.byWallet && nameRegistrarOn(token.chainId, token.contractAddress) !== null;
  useEffect(() => {
    if (!own) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once it isn't
  }, [own]);
  if (!own) return null;
  const props = { token, item, account, onClose };
  return createPortal(byWallet ? <TakeRecordByWallet {...props} wait={wait} /> : <TakeRecordByEmail {...props} env={env} />, document.body);
}
