import { keepData } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { isRevisionKey } from "@shop/checkout/chain/attempts";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect } from "react";

/**
 * Reads the Shop's data again when a request found it old, or when another tab made one for something this page may be
 * showing. Until each read on screen has answered, `current` is false and no form goes on with what it shows.
 */
export function ShopDataAgain() {
  // A frame drawn alone has no data to read.
  const qc = useContext(QueryClientContext);
  useEffect(() => {
    if (!qc) return;
    const readAgain = () => {
      // What no page shows is dropped, so that a form opened later can't start from it.
      qc.removeQueries({ type: "inactive" });
      void qc.invalidateQueries();
    };
    const current = () => qc.getQueryCache().findAll({ type: "active" }).every(({ state }) => !state.isInvalidated || state.data === undefined);
    const release = keepData({ readAgain, current });
    const onStorage = ({ key }: StorageEvent) => {
      if (key !== null && isRevisionKey(key)) readAgain();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      release();
    };
  }, [qc]);
  return null;
}
