// A purchase the relay didn't carry waits here for its buyer: try again later, or pay the network fee from the wallet.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import type { FeeRequest } from "@dcl/one-ui/apps/shop/checkout/purchase/payFee";
import type { ChainId } from "@shop/model/chain";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { PayFeeBody, payOffer, type PayOffer } from "../market/components/payFee";

export type FeeChoice = {
  offer: PayOffer;
  /** What it pays for, at the prices it was confirmed with: the cart may price them again meanwhile, or not at all. */
  lines: NonNullable<FeeRequest["lines"]>;
  /** Goes on with `from`, which sends only what was offered. */
  pay(from: Eip1193Provider): void;
  /** Ends the purchase with nothing sent. */
  later(): void;
  /** The network would reject it now: the purchase ends saying so. */
  fails(error: Error): void;
};

/** `ask` is a run's `RailContext.payFee`; `choice`, what it waits on. The page gone, nobody is left to answer it. */
export function useFeeChoice(): { choice: FeeChoice | null; ask(request: FeeRequest): Promise<Eip1193Provider | null> } {
  const [choice, setChoice] = useState<FeeChoice | null>(null);
  const waiting = useRef<FeeChoice | null>(null);
  useEffect(() => () => waiting.current?.later(), []);
  const ask = useCallback(
    ({ error, lines = [] }: FeeRequest) =>
      new Promise<Eip1193Provider | null>((resolve, reject) => {
        const offer = payOffer(error, { unsigned: true });
        if (!offer) return reject(error);
        const over = () => {
          waiting.current = null;
          setChoice(null);
        };
        const next: FeeChoice = {
          offer,
          lines,
          pay: (from) => (over(), resolve(from)),
          later: () => (over(), resolve(null)),
          fails: (e) => (over(), reject(e)),
        };
        waiting.current = next;
        setChoice(next);
      }),
    [],
  );
  return { choice, ask };
}

/** `children`: what is bought, and for how much. `onLater`: what follows leaving it for later. */
export function FeeChoiceBody({ choice, onLater, children }: { choice: FeeChoice; onLater?: () => void; children: ReactNode }) {
  return (
    <PayFeeBody
      testId="purchase-pays"
      chainId={choice.offer.call.chainId as ChainId}
      offer={choice.offer}
      unavailable="Buying with no network fee isn't available right now, and nothing was sent."
      onLater={() => {
        choice.later();
        onLater?.();
      }}
      onFails={choice.fails}
      onEnds={choice.later}
      send={choice.pay}
    >
      {children}
    </PayFeeBody>
  );
}
