import { useEffect, useState } from "react";

import { magicSigningKeyFor } from "@/data/lib/auth/magic-session";

/**
 * Whether `address` signed in here through Magic (Google, Apple, Discord or X). The browser's Magic marker can
 * outlive a login, so it counts only beside that account's own sign-in record. Read after mount, since the
 * server cannot tell: `undefined` until then, so a page neither offers nor refuses what depends on it too early.
 */
export function useMagicAccount(address: string): boolean | undefined {
  const [magic, setMagic] = useState<boolean>();
  useEffect(() => {
    setMagic(Boolean(magicSigningKeyFor(address)));
  }, [address]);
  return magic;
}
