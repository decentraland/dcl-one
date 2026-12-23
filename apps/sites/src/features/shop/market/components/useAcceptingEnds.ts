// The lock an acceptance on Ethereum left on its token when its dialog closed, ended from what the chain says of its records:
// its offer can leave the list, or run out, and then no dialog opens on it again to end it.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { isEthereumChain, type EthereumChainId } from "@shop/market/lib/sendIntent";
import { pageRecords, recordsOf, unresolved } from "../ethereum/records";
import { resolveRecords } from "../ethereum/resolve";
import { heldAcceptance, tokenKey } from "../store/cancelledOffers";
import { forgetSold } from "./offerReview";
import type { TokenRecord } from "./TokenAction";

const LOOK_MS = 15_000;

/** While `left`, a lock with no dialog open, looks until the acceptance is settled: one that went through keeps the token's lock. */
export function useAcceptingEnds(token: TokenRecord, account: string | null, left: boolean): void {
  const qc = useQueryClient();
  const { chainId } = token;
  const key = tokenKey(token);
  useEffect(() => {
    if (!left || !account || !isEthereumChain(chainId)) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const lock = heldAcceptance(key);
      if (!lock) return;
      const all = await resolveRecords(chainId as EthereumChainId, account, pageRecords.show(account), Date.now()).catch(() => null);
      if (over) return;
      const mine = recordsOf(all ?? [], lock.send.purchase).filter((r) => r.sentAt >= lock.send.since);
      if (mine.length === 0 || mine.some(unresolved)) return void (timer = setTimeout(look, LOOK_MS));
      if (!mine.some((r) => r.outcome === "success")) return lock.hold.release();
      lock.hold.sent();
      forgetSold(qc, account, token);
    };
    void look();
    return () => {
      over = true;
      clearTimeout(timer);
    };
    // The token by its key: its object is new on every read of its page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [left, account, chainId, key, qc]);
}
