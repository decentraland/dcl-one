import { useState } from "react";

import { Button, WalletBalance, WalletsPanel, type WalletNetworkDisplay } from "@dcl/one-ui";
import { GeneralEthereum, GeneralMana, GeneralPolygonMana, GeneralPolygonMatic } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { formatManaAmount, type WalletNetwork } from "@/data/lib/account/wallet";

import BuyManaModal from "../shop/mana/BuyManaModal";
import { useBuyManaByCard } from "../shop/mana/useBuyManaByCard";
import { ACCOUNT_COPY } from "./copy";
import { useManaBalance } from "./useWallet";
import { WalletTransactions } from "./WalletTransactions";

const NETWORK_DISPLAY = {
  ethereum: { label: "Ethereum MANA", Icon: GeneralEthereum, Mana: GeneralMana, tone: "blue", accent: true },
  polygon: { label: "Polygon MANA", Icon: GeneralPolygonMatic, Mana: GeneralPolygonMana, tone: "purple", accent: false },
} as const satisfies Record<WalletNetwork, WalletNetworkDisplay>;

const NETWORKS = Object.keys(NETWORK_DISPLAY) as WalletNetwork[];

function WalletBalanceCard({ identity, network, onBuy }: { identity: AuthIdentity; network: WalletNetwork; onBuy?: () => void }) {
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
          <Button size="sm" variant="secondary" onClick={onBuy}>
            Buy {display.label}
          </Button>
        ) : undefined
      }
    >
      <WalletTransactions account={identity.signer} network={network} display={display} />
    </WalletBalance>
  );
}

/** The wallets' balances; while this node sells MANA by card, each card can buy its network's MANA. */
export function WalletsSettings({ identity }: { identity: AuthIdentity }) {
  const byCard = useBuyManaByCard();
  const [buying, setBuying] = useState<WalletNetwork | null>(null);
  return (
    <WalletsPanel label={ACCOUNT_COPY.sections.wallets}>
      {NETWORKS.map((network) => (
        <WalletBalanceCard key={network} identity={identity} network={network} onBuy={byCard === "on" ? () => setBuying(network) : undefined} />
      ))}
      {buying ? (
        // The balance is on this page already: "View balance" closes the dialog onto it.
        <BuyManaModal account={identity.signer} network={buying} onClose={() => setBuying(null)} onViewBalance={() => setBuying(null)} />
      ) : null}
    </WalletsPanel>
  );
}
