import { useEffect, useState } from "react";

import { magicApiKey } from "@/data/lib/auth/magic-config";
import { hasMagicSession } from "@/data/lib/auth/magic-session";

/**
 * Whether this browser holds a Magic (email) session. Read after mount, since the server cannot tell:
 * `undefined` until then, so a page neither offers nor refuses what depends on it too early.
 */
export function useMagicAccount(): boolean | undefined {
  const [magic, setMagic] = useState<boolean>();
  useEffect(() => {
    setMagic(Boolean(magicApiKey()) && hasMagicSession());
  }, []);
  return magic;
}
