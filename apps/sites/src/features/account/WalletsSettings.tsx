import { useEffect, useRef, useState, type RefObject } from "react";

import { Button, WalletBalance, WalletsPanel, type WalletNetworkDisplay } from "@dcl/one-ui";
import { GeneralEthereum, GeneralMana, GeneralPolygonMana, GeneralPolygonMatic } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { formatManaAmount, type WalletNetwork } from "@/data/lib/account/wallet";

import BuyManaModal from "../shop/mana/BuyManaModal";
import { MANA_ON_ITS_WAY, ManaNotice, manaNoticeActionClass } from "../shop/mana/ManaNotice";
import { readPendingManaOrder, usePendingManaOrder } from "../shop/mana/pendingManaOrder";
import { useBuyManaByCard } from "../shop/mana/useBuyManaByCard";
import { useBuyManaPending, type BuyManaPace } from "../shop/mana/useBuyManaPending";
import { ACCOUNT_COPY } from "./copy";
import { useManaBalance } from "./useWallet";
import { WalletTransactions } from "./WalletTransactions";

const NETWORK_DISPLAY = {
  ethereum: { label: "Ethereum MANA", Icon: GeneralEthereum, Mana: GeneralMana, tone: "blue", accent: true },
  polygon: { label: "Polygon MANA", Icon: GeneralPolygonMatic, Mana: GeneralPolygonMana, tone: "purple", accent: false },
} as const satisfies Record<WalletNetwork, WalletNetworkDisplay>;

const NETWORKS = Object.keys(NETWORK_DISPLAY) as WalletNetwork[];

function WalletBalanceCard({
  identity,
  network,
  onBuy,
  buyRef,
}: {
  identity: AuthIdentity;
  network: WalletNetwork;
  onBuy?: () => void;
  buyRef?: RefObject<HTMLButtonElement | null>;
}) {
  const balance = useManaBalance(identity, network);
  const display = NETWORK_DISPLAY[network];

  return (
    <WalletBalance
      display={display}
      amount={balance.data === undefined ? undefined : formatManaAmount(balance.data)}
      pending={balance.isPending}
      unavailable={balance.isError}
      fetching={balance.isFetching}
      onRetry={() => void balance.refetch()}
      action={
        onBuy ? (
          // The network is in the visible name, so what a voice-control user reads is what the button is called.
          <Button ref={buyRef} size="sm" variant="secondary" onClick={onBuy}>
            Buy {display.label}
          </Button>
        ) : undefined
      }
    >
      <WalletTransactions account={identity.signer} network={network} display={display} />
    </WalletBalance>
  );
}

/**
 * The wallets' balances; while this node sells MANA by card, each card can buy its network's MANA. While a card order
 * is on its way, the processing notice (Figma `mana-notice` state=processing, placed above the cards) says so, offers
 * View status and follows the order, and the cards offer no second purchase: one order on its way per wallet.
 */
export function WalletsSettings({ identity, pace = {} }: { identity: AuthIdentity; pace?: BuyManaPace }) {
  const account = identity.signer;
  const byCard = useBuyManaByCard();
  const [buying, setBuying] = useState<WalletNetwork | null>(null);
  const { pending, dialog, viewStatus, closeDialog } = useBuyManaPending(account, { pollMs: pace.noticePollMs, followMs: pace.followMs });
  // A live order hides the cards' Buy MANA from the moment it is kept, so no second purchase can start.
  const kept = usePendingManaOrder(account);
  const buyRefs = { ethereum: useRef<HTMLButtonElement>(null), polygon: useRef<HTMLButtonElement>(null) };
  const viewStatusRef = useRef<HTMLButtonElement>(null);

  // A card's dialog closed on an order on its way: its Buy MANA left the page with the purchase, so focus goes to the
  // notice's View status once the notice shows.
  const [focusStatus, setFocusStatus] = useState(false);
  useEffect(() => {
    if (!focusStatus || !pending) return;
    viewStatusRef.current?.focus();
    setFocusStatus(false);
  }, [focusStatus, pending]);

  let modal = null;
  if (dialog) {
    // After an end the notice is gone and the cards offer Buy MANA again: focus goes to the one for where the MANA went.
    const landed = dialog.end?.read.network ?? dialog.network;
    modal = (
      <BuyManaModal
        key={`${dialog.orderId}:${dialog.end?.outcome ?? "follow"}`}
        account={account}
        network={dialog.network}
        resume={dialog}
        pollMs={pace.dialogPollMs}
        followMs={pace.followMs}
        returnFocusRef={dialog.end ? buyRefs[landed] : viewStatusRef}
        returnFocusFallbackRef={buyRefs[landed]}
        onClose={closeDialog}
        onViewBalance={closeDialog}
      />
    );
  } else if (buying) {
    modal = (
      // The balance is on this page already: "View balance" closes the dialog onto it.
      <BuyManaModal
        key="buy"
        account={account}
        network={buying}
        pollMs={pace.dialogPollMs}
        followMs={pace.followMs}
        // Its Buy MANA, by name (a click doesn't focus a button in every browser). Hidden while the order is kept, it
        // comes back as a new element after an end: the fallback finds that one.
        returnFocusRef={buyRefs[buying]}
        returnFocusFallbackRef={buyRefs[buying]}
        onClose={() => {
          setBuying(null);
          setFocusStatus(readPendingManaOrder(account) !== null);
        }}
        onViewBalance={() => setBuying(null)}
      />
    );
  }

  return (
    <WalletsPanel label={ACCOUNT_COPY.sections.wallets}>
      {pending ? (
        <ManaNotice
          processing
          lead={MANA_ON_ITS_WAY.lead}
          rest={MANA_ON_ITS_WAY.rest}
          action={
            <Button ref={viewStatusRef} size="md" variant="secondary" className={manaNoticeActionClass} onClick={viewStatus}>
              View status
            </Button>
          }
        />
      ) : null}
      {NETWORKS.map((network) => (
        <WalletBalanceCard
          key={network}
          identity={identity}
          network={network}
          buyRef={buyRefs[network]}
          onBuy={byCard === "on" && !kept ? () => setBuying(network) : undefined}
        />
      ))}
      {modal}
    </WalletsPanel>
  );
}
