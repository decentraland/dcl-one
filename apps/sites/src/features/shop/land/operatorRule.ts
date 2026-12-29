// Who an email account names as its rented LAND's operator, the one who can deploy scenes to it meanwhile: itself, or an
// address the transfers would give a token to (`isOperator`, which the sender holds the rent to as well). Its capitals,
// when it has both kinds, have to carry their checksum, as a transfer's recipient's do.
import { isOperator } from "@shop/market/lib/sendIntent";
import { parseEvmAddress } from "@shop/model/address";

import { mistyped } from "../market/purchase/transfer";

/** `refused`: nobody, or one of Decentraland's contracts or a wearable's, which can't deploy anything. */
export type OperatorProblem = "invalidAddress" | "mistyped" | "refused";

/** What keeps `typed` from being the operator of a LAND `account` rents; null for an address it can name. */
export function operatorProblem(typed: string, account: string): OperatorProblem | null {
  const text = typed.trim();
  const address = parseEvmAddress(text);
  if (!address) return "invalidAddress";
  if (mistyped(text)) return "mistyped";
  return isOperator(address.toLowerCase(), account) ? null : "refused";
}
