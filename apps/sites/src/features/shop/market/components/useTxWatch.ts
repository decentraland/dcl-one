import { useEffect, useReducer, useRef } from "react";

import type { ChainId } from "@shop/model/chain";
import { rpc } from "../lib/rpc";
import { bounded, READ_TIMEOUT_MS, type Receipt } from "../lib/tx";

/** How a transaction ended, once the network says. `dropped`: it can't run any more and did nothing, as when the wallet cancelled it. */
export type TxEnd = "confirmed" | "reverted" | "dropped";
/** What one look at it found. `waiting` also when it couldn't be read: that says nothing about how it ended. */
export type TxLook = TxEnd | "waiting";

const POLL_MS = 5_000;

/** The receipt of a transaction, read from the Shop's own node for its chain: the wallet may be on another network by now. */
export const readReceipt = (chainId: ChainId, hash: string): Promise<Receipt> => bounded(rpc<Receipt>(chainId, "eth_getTransactionReceipt", [hash]), READ_TIMEOUT_MS);

/** What a receipt says of its transaction. */
export const endOf = (receipt: Receipt): TxLook => (receipt?.status === "0x1" ? "confirmed" : receipt?.status === "0x0" ? "reverted" : "waiting");

export async function lookAtReceipt(chainId: ChainId, hash: string): Promise<TxLook> {
  return endOf(await readReceipt(chainId, hash));
}

/**
 * Keeps looking at a transaction while the screen that waits for it is open, after the purchase's own wait ran out, and
 * tells how it ended, once. `id` names what is watched: another one starts over, and null watches nothing. `look` may read
 * more than a receipt, since a transaction the wallet sent again with another fee has another hash, and the first never
 * gets one. It only reads: nothing is sent or asked of the wallet. A look that fails is `waiting`, an answer that comes
 * after the screen closed or moved on is dropped, and a hidden page looks at nothing until it is seen. `dropped` ends it only
 * when two looks in a row say so: what one of them read may come from nodes at different blocks. The screen renders again
 * after each look that ends nothing, as what it can tell may have changed (`nonceKnown`).
 */
export function useTxWatch(id: string | null, look: () => Promise<TxLook>, onEnd: (end: TxEnd) => void, pollMs: number = POLL_MS): void {
  const now = useRef({ look, onEnd });
  now.current = { look, onEnd };
  const [, looked] = useReducer((looks: number) => looks + 1, 0);
  useEffect(() => {
    if (id === null) return;
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    let before: TxLook = "waiting";
    const next = () => {
      timer = setTimeout(async () => {
        // Nobody sees the screen: nothing is read, and it isn't drawn again.
        if (document.hidden) {
          before = "waiting";
          return next();
        }
        // Called inside a promise, so that a look that throws at once fails as any other.
        const found = await Promise.resolve().then(() => now.current.look()).catch((): TxLook => "waiting");
        if (!open) return;
        const ended = found !== "waiting" && (found !== "dropped" || before === "dropped");
        before = found;
        if (ended) return now.current.onEnd(found);
        looked();
        next();
      }, pollMs);
    };
    next();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [id, pollMs]);
}
