// A used NAME an email account just bought: its ENS record still says where it points, for whoever controlled it before, so
// taking it over goes right after, with what the account confirmed for it. The NAME is the account's either way: what doesn't
// go through stays offered here, and on the NAME's page (TakeRecordDialog).
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { ShopEthereumSend, shopEthereumChecks, type ShopEthereumItem, type ShopEthereumSendState, type ShopEthereumSentStep, type ShopEthereumUsd } from "@dcl/one-ui";
import { useLeaveHold } from "../../checkout/components/CheckoutDialog";
import { TakeRecordByEmail, useTakeRecord } from "../../market/components/TakeRecordDialog";
import { markFailureSeen } from "../../market/components/useEthereumAction";
import type { EthereumWallet } from "../../market/ethereum/capability";
import { useEthereumPurchase, type EthereumPurchaseEnv } from "../../market/ethereum/useEthereumPurchase";
import { useNameRecord } from "../lib/useNameRecord";
import { useAssignName } from "../../names/AssignName";

/** The node that answers next may not have the purchase's block yet, and still see the NAME with its seller. */
const LOOKS = { times: 5, everyMs: 3_000 };

type Props = {
  bought: Extract<ShopEthereumSendState, { kind: "complete" }>;
  txUrl: string | null;
  usd: ShopEthereumUsd;
  token: { chainId: number; contractAddress: string; tokenId: string };
  account: string;
  item: ShopEthereumItem;
  /** The most ETH wei confirmed for the record, with the purchase; null when nothing was: it is asked for here. */
  confirmed: bigint | null;
  /**
   * The wallet the purchase was confirmed with. It is what lets the record be sent once with no other press: taken from here
   * as it is used, by whoever outlives this screen, so that one drawn again for the same purchase sends nothing by itself.
   */
  pressedWith: RefObject<EthereumWallet | null>;
  /** The NAME was the account's and isn't any more, or can't be told: it isn't called theirs. */
  withdrawn?: boolean;
  onMyItems?(): void;
  onClose(): void;
  env?: EthereumPurchaseEnv;
};

export function BoughtName({ bought, txUrl, usd, token, account, item, confirmed, pressedWith, withdrawn = false, onMyItems, onClose, env }: Props) {
  const purchase = useTakeRecord(token, account, item);
  const view = useEthereumPurchase(purchase, env, { staysOnceSent: true });
  // `next`: it goes on by itself, as confirmed with the purchase, until it is sent or can't be.
  const [next, setNext] = useState(() => confirmed !== null && pressedWith.current !== null);
  // The page keeps one store per NAME and account, so it may hold how an earlier purchase of this NAME ended: that is read
  // again before anything here goes by it. One being sent is left to go on.
  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => {
    const { send, done, review } = view;
    if (done || review || (next && send && send.kind !== "sending")) void view.refresh();
    setOpened(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, before the paint
  }, []);
  const { record, checking, check, took } = useNameRecord(token, account);
  const [asked, setAsked] = useState(false);
  const looks = useRef(0);
  const { send, review, busy, done } = opened ? view : { send: null, review: null, busy: true, done: null };
  const { refresh } = view;
  const unseen = send?.kind === "failed" && send.reason === "rejected" && send.cause === "moved";
  const looksAgain = unseen && looks.current < LOOKS.times;
  const read = !busy && view.funds !== "checking";
  useEffect(() => {
    if (!looksAgain || busy) return;
    const timer = setTimeout(() => {
      looks.current += 1;
      void refresh();
    }, LOOKS.everyMs);
    return () => clearTimeout(timer);
  }, [looksAgain, busy, refresh]);
  useEffect(() => {
    // A read still on its way keeps what the last one found on screen: only what it answers counts.
    if (!next || looksAgain || (send?.kind !== "sending" && (busy || !(done || send || read)))) return;
    setNext(false);
    const wallet = pressedWith.current;
    pressedWith.current = null;
    // Only up to what was confirmed: a fee past it is asked for again.
    if (!done && !send && wallet && review && review.fee.max <= confirmed! && view.funds !== "checking" && shopEthereumChecks(view.funds).eth.state === "ready") void view.confirmWith(wallet, review);
  }, [next, looksAgain, busy, done, send, read, review, confirmed, pressedWith, view]);
  const failed = send?.kind === "failed" && !unseen;
  useEffect(() => {
    if (failed) check();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per failure
  }, [failed]);
  // Told on this screen: the NAME's page, asked for it later, reads it again rather than tell it once more.
  const told = send?.kind === "failed" && !next && !looksAgain ? send : null;
  useEffect(() => {
    if (told) markFailureSeen(told);
  }, [told]);
  useEffect(() => {
    if (done) took();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it ends
  }, [done !== null]);

  const shown = done ? "taken" : record;
  // Where the NAME points comes first: the avatar's name is offered once that is the account's.
  const assign = useAssignName(shown === "taken" ? { name: item.name, account } : null, onClose);

  const going = next || looksAgain || send?.kind === "sending";
  // Once it is sent it goes on without this dialog, as the purchase did.
  const held = next || looksAgain || view.mustStayOpen;
  useLeaveHold(held);
  const close = () => {
    if (!held) onClose();
  };
  if (going && (next || send?.kind === "sending")) {
    const own: readonly ShopEthereumSentStep[] = send?.kind === "sending" ? send.steps : [{ step: "take-record", state: "waiting" }];
    return <ShopEthereumSend state={{ kind: "sending", steps: [...bought.steps, ...own] }} txUrl={view.txUrl ?? txUrl} usd={usd} onClose={close} />;
  }
  // One asked for here, or whose send ended in something to decide: its own dialog says it. One that failed is told on this one.
  const stopped = view.waitsForAnother !== null || view.historyBlocked;
  if (!done && (send?.kind === "fee-moved" || send?.kind === "unconfirmed" || (asked && (!failed || stopped))))
    return <TakeRecordByEmail token={token} item={item} account={account} onClose={onClose} env={env} />;
  if (assign.dialog) return assign.dialog;
  const step = done?.steps.at(-1) ?? (failed ? (send.steps.at(-1) ?? { step: "take-record" as const, state: "waiting" as const }) : undefined);
  return (
    <ShopEthereumSend
      state={bought}
      txUrl={view.txUrl ?? txUrl}
      usd={usd}
      record={withdrawn ? undefined : shown}
      recordStep={step}
      busy={checking || busy}
      onTakeRecord={() => {
        setAsked(true);
        if (send?.kind === "failed") void view.refresh();
      }}
      onCheckRecord={check}
      onMyItems={onMyItems}
      onAssign={(!withdrawn && assign.action) || undefined}
      onClose={close}
    />
  );
}
