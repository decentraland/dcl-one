// from: shop@94584a5c:app/src/hooks/useBalance.ts, app/src/hooks/useCreditPacks.ts, app/src/hooks/useManaBalance.ts,
//       app/src/hooks/useManaRate.ts
// The buyer's balances as react-query hooks over the services (checkout/services.tsx). The credit
// balance polls ONLY while credits are held, aimed at the moment they can come back (the server's own
// sweep, 15 s cadence otherwise) and refetched on focus while held; an ordinary session never polls.

import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { useManaBalanceRead } from "@/data/lib/shop/mana-balance";
import { manaRateQueryOptions } from "@dcl/one-ui/apps/shop/checkout/lib/mana-rate";
import { settlementChainId } from "@dcl/one-ui/apps/shop/checkout/chain/config";
import { gaslessEnabled } from "@/data/lib/shop/checkout/chain/config";
import type { ManaWei } from "@shop/model/money";
import type { Session } from "@shop/model/settlement";
import { useShopServices } from "@dcl/one-ui/apps/shop/checkout/services";
import { getUsdBalance, type UsdBalance } from "@shop/credits/credits";
import { creditsBalanceKey, CREDITS_BALANCE_QUERY_KEY, nextBalancePoll } from "@shop/credits/balance-query";
import { heldWithoutSpent, spentCredits, subscribeSpentCredits, type ShownHeldCredits } from "@shop/credits/spentCredits";
import { returningCredits, subscribeEndedCredits, type ReturningCredits } from "@shop/credits/endedCredits";
import { ENDED_CREDITS_KEY } from "@shop/checkout/persistenceKeys";
import { pageLocalStorage } from "@web-core/pageStorage";
import { fetchCreditPacks, type CreditPack } from "@shop/credits/packs";

/** The signed-in account's spendable credits (1 credit = $0.10). */
export function useBalance(address: string | null | undefined) {
  const { client } = useShopServices();
  return useQuery<UsdBalance>({
    queryKey: creditsBalanceKey(address),
    enabled: !!address,
    staleTime: 30_000,
    refetchOnWindowFocus: (query) => !!query.state.data?.held,
    refetchInterval: (query) => nextBalancePoll(query.state.data),
    queryFn: ({ signal }) => getUsdBalance(address!, client, signal),
  });
}

/**
 * Reads the credits again once a payment with them ended without being known to have gone through: the node may keep them
 * on hold a while. Only then: read while a purchase is under way, its own credits would show as on hold.
 */
export function readCreditsAgain(queries: QueryClient): void {
  void queries.invalidateQueries({ queryKey: [CREDITS_BALANCE_QUERY_KEY] });
}

/** Hears of a purchase that went through here or in another tab. */
function subscribeSpent(listener: () => void): () => void {
  const off = subscribeSpentCredits(listener);
  window.addEventListener("storage", listener);
  return () => {
    off();
    window.removeEventListener("storage", listener);
  };
}

/** The credits shown as on hold: those of purchases not yet known to have gone through. For display only (see `useBalance`). */
export function useHeldCredits(address: string | null | undefined): ShownHeldCredits | undefined {
  const { data } = useBalance(address);
  const spent = useSyncExternalStore(subscribeSpent, useCallback(() => spentCredits(pageLocalStorage(), address), [address]), () => "[]");
  return address ? heldWithoutSpent(data?.held, spent) : undefined;
}

/** How many are kept: the node drops each within minutes, and an id never comes back. */
const ENDED_KEPT = 50;
/** What this page heard end, whatever storage took of it. */
let endedHere: string[] = [];

function endedKept(): string[] {
  try {
    const stored: unknown = JSON.parse(pageLocalStorage()?.getItem(ENDED_CREDITS_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

const endedSnapshot = () => JSON.stringify([...new Set([...endedKept(), ...endedHere])].slice(-ENDED_KEPT));

// From the start, so none that ends before a screen asks is missed; kept for the cart to say it after a reload too.
subscribeEndedCredits((ids) => {
  endedHere = [...endedHere, ...ids].slice(-ENDED_KEPT);
  try {
    pageLocalStorage()?.setItem(ENDED_CREDITS_KEY, endedSnapshot());
  } catch {
    // Storage full or blocked: this page still knows.
  }
});

function subscribeEnded(listener: () => void): () => void {
  const off = subscribeEndedCredits(listener);
  window.addEventListener("storage", listener);
  return () => {
    off();
    window.removeEventListener("storage", listener);
  };
}

/**
 * The Credits on hold from purchases that ended without buying, which come back on their own; null when there are none, and
 * while the balance can't be read.
 */
export function useReturningCredits(address: string | null | undefined): ReturningCredits | null {
  const { isError } = useBalance(address);
  const held = useHeldCredits(address);
  const ended = useSyncExternalStore(subscribeEnded, endedSnapshot, () => "[]");
  return useMemo(() => (isError ? null : returningCredits(held, new Set(JSON.parse(ended) as string[]))), [isError, held, ended]);
}

/** A dash when the balance failed to load: a misleading 0 reads as "you have no credits". */
export function balanceLabel(balance: UsdBalance | undefined, isError: boolean): string | number {
  return isError ? "—" : (balance?.credits ?? 0);
}

/**
 * The node's pack catalogue: null until it answers, and when it can't be read or lists no pack (`isError`). The bundled
 * packs never stand in for it: the node sells its own Credits at its own prices, whatever pack the buyer was shown.
 */
export function useCreditPacks(): { packs: CreditPack[] | null; isLoading: boolean; isError: boolean; retry(): void } {
  const { client } = useShopServices();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["shop-credit-packs"],
    queryFn: async ({ signal }) => {
      const packs = await fetchCreditPacks(client, signal);
      if (!packs.length) throw new Error("The node lists no Credits pack");
      return packs;
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
  return { packs: data ?? null, isLoading, isError: isError && !data, retry: () => void refetch() };
}

/** MANA the account holds on one chain (the settlement chain by default), over our RPC. */
export function useManaBalance(address: string | null | undefined, chainId: number = settlementChainId()) {
  const { reader } = useShopServices();
  return useManaBalanceRead(address, chainId, reader, 30_000);
}

/** Whether MANA purchases go through the relay: the services' setting, else the deployment's, as the MANA rail reads it. */
export function manaRelayed(gasless: boolean | undefined): boolean {
  return (gasless ?? gaslessEnabled()) !== false;
}

/**
 * The MANA a buyer is shown, which decides whether it is offered MANA (`offersMana`): a web2 account pays MANA only through
 * the relay (its in-app signer holds no gas), so with the relay off it is shown none, a saved MANA choice included.
 */
export function shownManaBalance(session: Session, balance: bigint | null | undefined, relayed: boolean): ManaWei | null {
  if (balance == null || (session.kind === "web2" && !relayed)) return null;
  return balance as ManaWei;
}

/** The reference MANA/USD rate. */
export function useManaRate(enabled = true) {
  const { reader } = useShopServices();
  return useQuery({ ...manaRateQueryOptions({ reader }), enabled });
}
