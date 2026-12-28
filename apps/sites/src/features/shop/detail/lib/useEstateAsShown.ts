// What a wallet's purchase of an Estate waits for, sold by an order or by a trade: the parcels the page shows have to be
// the ones the registry holds. Its owner can change them while the listing and its page stay as they were.
import { useEffect, useState } from "react";
import type { Hex } from "viem";

import { rpcReader, type ChainReader } from "@dcl/one-ui/apps/shop/land/evm";
import { landCategoryOf } from "@shop/land/contracts";
import { readEstateAsShown, type EstateAsShown } from "@shop/land/estate";

/** `blocked`: why it can't be bought yet. `changed`: it never can from this page. Neither, for anything but an Estate. */
export type EstateCheck = { blocked: string | null; changed: boolean; fingerprint?: Hex };

/**
 * Reads the Estate once for each opening of its dialog, and compares it with the parcels the page had then: a page that
 * shows others later leaves the dialog as it is, and the contract refuses an Estate with another fingerprint.
 */
export function useEstateAsShown({ contractAddress, tokenId, parcels, reader }: { contractAddress?: string; tokenId?: string; parcels?: readonly { x: number; y: number }[]; reader?: ChainReader }): EstateCheck {
  const category = contractAddress ? landCategoryOf(contractAddress) : null;
  const chainId = category?.category === "estate" ? category.network.chainId : null;
  const [shown] = useState(parcels ?? []);
  const [read, setRead] = useState<EstateAsShown | "reading" | "failed">("reading");
  useEffect(() => {
    if (chainId === null || !contractAddress || !tokenId) return;
    const ctrl = new AbortController();
    readEstateAsShown(reader ?? rpcReader(chainId), contractAddress, tokenId, shown, ctrl.signal).then(
      (now) => !ctrl.signal.aborted && setRead(now),
      () => !ctrl.signal.aborted && setRead("failed"),
    );
    return () => ctrl.abort();
  }, [chainId, contractAddress, tokenId, reader, shown]);
  if (chainId === null) return { blocked: null, changed: false };
  if (read === "reading") return { blocked: "Reading this Estate's parcels…", changed: false };
  if (read === "failed") return { blocked: "We couldn't read this Estate's parcels to confirm what you are buying. Try again in a moment.", changed: false };
  return { blocked: null, changed: !read.asShown, fingerprint: read.fingerprint };
}
