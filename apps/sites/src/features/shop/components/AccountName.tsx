import { useEffect, useState } from "react";

import { ShopUserCell } from "@dcl/one-ui";
import { useCreatorProfile } from "@dcl/one-ui/apps/shop/useShopProfiles";
import { accountLabel, shortAddress } from "@shop/model/address";
import { accountHref, ActivityLink } from "../detail/components/ItemActivity";

/**
 * An account by what it is called (`accountLabel`): its profile's name, or its short address. The whole address is its title.
 * A name is kept apart from the text around it (`bdi`): its direction changes nobody else's.
 */
export function AccountName({ address }: { address: string }) {
  const { profile } = useCreatorProfile(address);
  return (
    <bdi dir="auto" title={address}>
      {accountLabel(address, profile)}
    </bdi>
  );
}

/** An account in a table: its picture and its name, as a link to its page. `you`: it is the visitor's own. */
export function AccountCell({ address, you = false, testId }: { address: string; you?: boolean; testId?: string }) {
  const { profile } = useCreatorProfile(address);
  return <ShopUserCell address={address} profile={profile} label={you ? "You" : undefined} href={accountHref(address)} Link={ActivityLink} testId={testId} />;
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
