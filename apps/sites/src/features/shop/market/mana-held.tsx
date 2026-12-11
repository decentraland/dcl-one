// Whether a web2 account holds MANA it can spend: the Marketplace's `mana` audience (library/shop/market/access-rule.ts)
// opens resales and offers on Polygon to it then. Read with the header's own MANA query, so it adds no read.
import type { ReactNode } from "react";

import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { EnsureQueryClient, useShopServices } from "../checkout/services";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { manaRelayed, shownManaBalance, useManaBalance } from "../credits/hooks";

/**
 * `true` when the signed-in web2 account holds Polygon MANA it can spend through the relay; `null` while unread, and
 * `false` once a read failed, so a gate waiting on it ends.
 */
export function useWeb2ManaHeld(): boolean | null {
  const wallet = useShopWallet();
  const { gasless } = useShopServices();
  const web2 = wallet.session.kind === "web2";
  const balance = useManaBalance(web2 ? wallet.account : null);
  if (!web2) return null;
  // With the relay off a web2 account is shown no MANA (it holds no gas to pay with), so it holds none here either.
  const shown = shownManaBalance(wallet.session, balance.data, manaRelayed(gasless));
  if (balance.isError) return false;
  if (shown === null) return balance.data === undefined && manaRelayed(gasless) ? null : false;
  return shown > 0n;
}

function ManaHeld({ children }: { children: ReactNode }) {
  return <ShopManaHeldContext.Provider value={useWeb2ManaHeld()}>{children}</ShopManaHeldContext.Provider>;
}

/** The site's query client where there is one (the header's MANA query shares it), else its own. */
export function ShopManaHeldProvider({ children }: { children: ReactNode }) {
  return (
    <EnsureQueryClient>
      <ManaHeld>{children}</ManaHeld>
    </EnsureQueryClient>
  );
}
