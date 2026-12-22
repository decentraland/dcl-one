import { useEffect, useState } from "react";

import { magicSigningKeyFor } from "@/data/lib/auth/magic-session";

/**
 * Whether `address` signed in here through Magic (Google, Apple, Discord or X). The browser's Magic marker can
 * outlive a login, so it counts only beside that account's own sign-in record. Read after mount, since the
 * server cannot tell: `undefined` until then, and until the answer is for this `address`, so a page neither offers
 * nor refuses what depends on it too early, or for another account.
 */
export function useMagicAccount(address: string): boolean | undefined {
  const [read, setRead] = useState<{ address: string; magic: boolean }>();
  useEffect(() => {
    setRead({ address, magic: Boolean(magicSigningKeyFor(address)) });
  }, [address]);
  return read?.address === address ? read.magic : undefined;
}
