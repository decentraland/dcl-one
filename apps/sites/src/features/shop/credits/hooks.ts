// from: shop@94584a5c:app/src/hooks/useBalance.ts, app/src/hooks/useCreditPacks.ts, app/src/hooks/useManaBalance.ts,
//       app/src/hooks/useManaRate.ts
// The buyer's balances as react-query hooks over the services (checkout/services.tsx). The credit
// balance polls ONLY while credits are held, aimed at the moment they can come back (the server's own
// sweep, 15 s cadence otherwise) and refetched on focus while held; an ordinary session never polls.

import { useQuery } from "@tanstack/react-query";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { manaRateQueryOptions } from "@dcl/one-ui/apps/shop/checkout/lib/mana-rate";
import { settlementChainId } from "@dcl/one-ui/apps/shop/checkout/chain/config";
import { useShopServices } from "@dcl/one-ui/apps/shop/checkout/services";
import { getUsdBalance, type UsdBalance } from "@shop/credits/credits";
import { creditsBalanceKey, nextBalancePoll } from "@shop/credits/balance-query";
import { CREDIT_PACKS, fetchCreditPacks, type CreditPack } from "@shop/credits/packs";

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

/** A dash when the balance failed to load: a misleading 0 reads as "you have no credits". */
export function balanceLabel(balance: UsdBalance | undefined, isError: boolean): string | number {
  return isError ? "—" : (balance?.credits ?? 0);
}

export function useCreditPacks(): { packs: CreditPack[]; isLoading: boolean; isError: boolean } {
  const { client } = useShopServices();
  const { data, isLoading, isError } = useQuery({
    queryKey: ["shop-credit-packs"],
    queryFn: ({ signal }) => fetchCreditPacks(client, signal),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const packs = data && data.length > 0 ? data : CREDIT_PACKS;
  return { packs, isLoading: isLoading && data === undefined, isError };
}

export function useManaBalance(address: string | null | undefined, chainId: number = settlementChainId()) {
  const { reader } = useShopServices();
  return useQuery({
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    staleTime: 30_000,
    queryFn: () => readManaBalanceWei(address!, chainId, reader),
  });
}

export function useManaRate(enabled = true) {
  const { reader } = useShopServices();
  return useQuery({ ...manaRateQueryOptions({ reader }), enabled });
}
