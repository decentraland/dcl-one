import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { manaBalanceQuery, manaTransfersQuery } from "@/data/lib/account/queries";
import type { WalletNetwork } from "@/data/lib/account/wallet";

export function useManaBalance(identity: AuthIdentity, network: WalletNetwork) {
  return useQuery(manaBalanceQuery(identity, network));
}

export function useManaTransfers(account: string, network: WalletNetwork, enabled: boolean) {
  return useInfiniteQuery({ ...manaTransfersQuery(account, network), enabled });
}
