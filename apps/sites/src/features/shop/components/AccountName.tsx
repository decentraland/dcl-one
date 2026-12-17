import { useEffect, useState } from "react";

import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { shortAddress } from "@shop/model/address";

/**
 * An account by the name of its profile, or by its short address without one. The whole address is its title. A name is kept
 * apart from the text around it (`bdi`): its direction changes nobody else's.
 */
export function AccountName({ address }: { address: string }) {
  const { profile } = useCreatorProfile(address);
  return (
    <bdi dir="auto" title={address}>
      {profile?.name.trim() || shortAddress(address)}
    </bdi>
  );
}

/** How long the pointer rests on a map before the owner under it is looked up: crossing it asks for nobody. */
const REST_MS = 200;

/** The owner of the parcel under the pointer: its address at once, and its name once the pointer rests there. */
export function HoveredAccountName({ address }: { address: string }) {
  const [rested, setRested] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setRested(address), REST_MS);
    return () => clearTimeout(timer);
  }, [address]);
  return rested === address ? <AccountName address={address} /> : <>{shortAddress(address)}</>;
}
