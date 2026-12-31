// The MANA a connected wallet pays a purchase with, in the dialogs paid in MANA only (LandTradeBuy, LegacyOrderBuy).
import { Alert, Button, ShopManaText } from "@dcl/one-ui";
import { chainLabel, type ChainId } from "@shop/model/chain";
import type { ManaWei } from "@shop/model/money";

import { ManaShortWarning } from "../../checkout/components/CheckoutDialog";
import { useManaBalance } from "../../credits/hooks";
import { manaNetworkOf } from "../../market/components/kit";

/** What the wallet's balance says of the price. Only `covers` lets the purchase start: pressing Buy may ask for an approval, which costs gas. */
export type ManaPayment = {
  /** The balance, for the dialog's head; null until it is read, and once a later read fails. */
  held: ManaWei | null;
  covers: boolean;
  /** The balance, when it was read and is less than the price. */
  short: ManaWei | null;
  /** The balance is being read: for the first time, again after a read that failed, or again because it is no longer fresh. */
  reading: boolean;
  failed: boolean;
  retry(): void;
};

/** `account`'s MANA on `chainId` against `price`. Without an account nothing is read, and nothing is covered. */
export function useManaPayment(account: string | null, chainId: ChainId, price: ManaWei): ManaPayment {
  const balance = useManaBalance(account, chainId);
  const read = balance.isSuccess ? (balance.data as ManaWei) : null;
  const failed = balance.isError && !balance.isFetching;
  const enough = read !== null && read >= price;
  // An old balance that covered the price may not any more: it starts nothing until its new read answers.
  const rechecking = balance.isStale && balance.isFetching;
  return {
    held: read,
    covers: enough && !rechecking,
    short: read !== null && !enough ? read : null,
    reading: !!account && !failed && (read === null || (enough && rechecking)),
    failed,
    retry: () => void balance.refetch(),
  };
}

/** Read out while the purchase waits for the balance; on screen, Buy shows it. */
export const CHECKING_MANA = "Checking your MANA balance…";

/**
 * How the purchase is paid, or why it can't be yet: the balance couldn't be read, or falls short of the price.
 * `relayed`: the relay sends it, so the wallet pays no network fee. `feeShort`: the wallet's ETH doesn't cover the network fee, and its own notice (`WalletFeeNote`) says how it is paid.
 */
export function ManaPaymentNote({ payment, chainId, relayed = false, feeShort = false }: { payment: ManaPayment; chainId: ChainId; relayed?: boolean; feeShort?: boolean }) {
  if (payment.failed) {
    return (
      <Alert
        tone="warning"
        role="alert"
        data-testid="mana-unread"
        control={
          <Button size="sm" variant="secondary" type="button" onClick={payment.retry}>
            Try again
          </Button>
        }
      >
        We couldn&apos;t read your MANA balance, so this purchase can&apos;t start yet.
      </Alert>
    );
  }
  if (payment.short !== null) return <ManaShortWarning balance={payment.short} chainId={chainId} />;
  if (feeShort) return null;
  return (
    <Alert tone="info">
      Paid with <ShopManaText network={manaNetworkOf(chainId)} /> from your wallet on <b>{chainLabel(chainId)}</b>. {relayed ? "There's no network fee." : "Your wallet also pays the network fee."}
    </Alert>
  );
}
