// What an email account lets the Marketplace do before its first sale in a collection on Polygon, said in the review of an
// accepted offer and of a listing. It reads nothing to tell whether older listings are still open: a read can miss one that the
// contract still takes, so the note always says what they would do.

import { ShopContractLink } from "@dcl/one-ui";
import { shopPath } from "@shop/route-pages";
import { DialogHint } from "./tokenDialog";

export function EmailPermissionNote({ action, testId }: { action: "Accepting" | "Selling"; testId: string }) {
  return (
    <DialogHint testId={testId}>
      {action} lets the Marketplace transfer your items in this collection. You can turn that off in the{" "}
      <ShopContractLink name="Shop settings" href={shopPath("settings")} />. Any other listings you still have in this collection can be
      bought again at their prices.
    </DialogHint>
  );
}
