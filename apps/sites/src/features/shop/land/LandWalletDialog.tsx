import { createPortal } from "react-dom";

import type { ChainId } from "@shop/model/chain";
import { DialogShell } from "../checkout/components/CheckoutDialog";
import { BlockedBody, TokenAsset, useSignerBlock } from "../market/components/tokenDialog";

export type LandWalletDialogProps = {
  title: string;
  /** What the wallet is needed for, as a sentence starts with it: "Claiming LAND back". */
  what: string;
  asset: { chainId: number; name: string; image: string; category: "parcel" | "estate" };
  onClose(): void;
};

/** What the wallet needs before it can act on a LAND: to be here, on the account that signed in and on the LAND's network. */
export default function LandWalletDialog({ title, what, asset, onClose }: LandWalletDialogProps) {
  const block = useSignerBlock({ what, managed: false, sendsOn: asset.chainId as ChainId });
  if (!block) return null;
  return createPortal(
    <DialogShell title={title} subject={asset.name} testId="shop-land-wallet" busy={false} onClose={onClose}>
      <BlockedBody asset={<TokenAsset token={asset} />} block={block} onClose={onClose} testId="shop-land-wallet-blocked" />
    </DialogShell>,
    document.body,
  );
}
