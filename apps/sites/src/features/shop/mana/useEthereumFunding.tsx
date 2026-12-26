// What an email account's purchase or offer on Ethereum is short of, bought by card from the same dialog.
import { useEffect, useRef, useState } from "react";

import type { TransakCurrency } from "@shop/checkout/lib/transak";
import BuyManaModal from "./BuyManaModal";
import { useBuyManaByCard } from "./useBuyManaByCard";
import { useBuyManaPending } from "./useBuyManaPending";

/**
 * Buying by card what a transaction on Ethereum is short of, MANA or ETH: the dialog to show, if any, and what opens it.
 * An order already on its way opens on its status, so nobody pays twice, and the funds are read again once an order ends
 * or its dialog closes. `free`: the screen that asks can give way to the dialog. `stopped`: what it would pay for can't go
 * on (a token reported as stolen), so no new order is opened; one already opened is followed.
 */
export function useEthereumFunding({ account, free, refresh, stopped = false }: { account: string | null; free: boolean; refresh: () => void; stopped?: boolean }) {
  const byCard = useBuyManaByCard();
  const mana = useBuyManaPending(account);
  const eth = useBuyManaPending(account, { currency: "ETH" });
  const orders = { MANA: mana, ETH: eth };
  // The account the dialog was opened for: another one closes it.
  const [buying, setBuying] = useState<{ account: string; currency: TransakCurrency } | null>(null);
  if (buying && buying.account !== account) setBuying(null);

  const onItsWay = [mana.pending?.orderId, eth.pending?.orderId].filter(Boolean).join();
  const before = useRef(onItsWay);
  useEffect(() => {
    const ended = before.current !== "" && before.current !== onItsWay;
    before.current = onItsWay;
    if (ended && free) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per order that ends
  }, [onItsWay]);

  const buy = (currency: TransakCurrency) => {
    if (byCard !== "on" || !account) return undefined;
    return () => (orders[currency].pending ? orders[currency].viewStatus() : setBuying({ account, currency }));
  };
  // An end that was followed here comes first: it says what happened to money already paid.
  const currency = eth.dialog ? "ETH" : mana.dialog ? "MANA" : buying?.currency;
  let dialog = null;
  if (free && account && currency) {
    const resume = orders[currency].dialog ?? undefined;
    dialog = (
      <BuyManaModal
        key={resume ? `${currency}:${resume.orderId}:${resume.end?.outcome ?? "follow"}` : currency}
        account={account}
        currency={currency}
        network={resume?.network ?? "ethereum"}
        resume={resume}
        unpaidToIntro
        stopped={stopped}
        onClose={() => {
          orders[currency].closeDialog();
          setBuying(null);
          refresh();
        }}
      />
    );
  }
  return { dialog, onBuyMana: buy("MANA"), onBuyEth: buy("ETH"), onItsWay: { mana: mana.pending !== null, eth: eth.pending !== null } };
}
