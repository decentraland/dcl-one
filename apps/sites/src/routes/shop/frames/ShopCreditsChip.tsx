// from: decentraland-ui2@3.23.8:dist/components/Navbar (ShopCreditsBalanceButton, ShopCreditsIcon, formatBalance);
//       shop@3a322cf9:app/src/components/NavBar/NavBar.tsx (shopCreditsBalance, onClickShopCredits, HeldCredits)
// The signed-in buyer's credits in the global bar, before the bell. Hidden while the balance loads or when it
// fails (a 0 there would read as "you have no credits"); a loaded 0 shows. It opens the pack picker, except in
// the iOS web view, which may not sell credits: there the number shows without being a way to buy more.
import { NavCreditsBalance, SitesLocaleContext } from "@dcl/one-ui";
import { Link } from "react-router";
import { formatCreditsBalance } from "@shop/credits/balance-query";

import { EnsureQueryClient } from "@/features/shop/checkout/services";
import HeldCredits, { OwedCredits } from "@/features/shop/credits/components/HeldCredits";
import { useBalance, useHeldCredits } from "@/features/shop/credits/hooks";
import { SHOP_BASE } from "@shop/route-aliases";
import { useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { useContext } from "react";
import { navProfileCopy } from "@/features/components/chrome/nav-profile-copy";

function Chip() {
  const locale = useContext(SitesLocaleContext)?.locale ?? "en";
  const currency = navProfileCopy[locale].labels.credits;
  const { account } = useShopWallet();
  const { data, isLoading, isError } = useBalance(account);
  if (!account || isLoading || isError) return null;
  const shown = formatCreditsBalance(data?.credits ?? 0);
  const props = { label: shown, tooltip: currency, "data-testid": "navbar-credits" };
  return isIapMode() ? (
    <NavCreditsBalance {...props} as="span" role="img" aria-label={shown} tabIndex={0} />
  ) : (
    <NavCreditsBalance {...props} as={Link} to={`${SHOP_BASE}/credits`} />
  );
}

export default function ShopCreditsChip() {
  return (
    <EnsureQueryClient>
      <Chip />
    </EnsureQueryClient>
  );
}

function Held() {
  const { account } = useShopWallet();
  const { data } = useBalance(account);
  return (
    <>
      <OwedCredits credits={data?.owedCredits} />
      <HeldCredits held={useHeldCredits(account)} owing={!!data?.owedCredits} />
    </>
  );
}

/** Credits owed and credits a purchase holds, beside the subnav's Buy Credits: the nearest surface to the balance they explain. Nothing unless there are some. */
export function ShopHeldCredits() {
  return (
    <EnsureQueryClient>
      <Held />
    </EnsureQueryClient>
  );
}
