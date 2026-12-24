import { landNetwork } from "@shop/land/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { NAME_PRICE_WEI, nameTokenIdOf, registrarAbi } from "@shop/names/name";
import { lookAtReceipt, type TxLook } from "../market/components/useTxWatch";
import { readContract } from "../market/lib/rpc";
import { bounded, READ_TIMEOUT_MS } from "../market/lib/tx";
import { lookAt, lookAtApproval, lookAtClearing } from "../market/purchase/lookAtPurchase";
import type { AcrossNameStatus } from "./names";

/**
 * What a NAME purchase is waiting for. With MANA on Ethereum: the `clearing` of an earlier allowance, the `approval`, the
 * `registration`. With Credits: their `payment` on Polygon, then its `crossing` to Ethereum, where the NAME is registered;
 * `payment-approval` is the approval of the MANA that goes beside the Credits.
 */
export type NameWait = "clearing" | "approval" | "registration" | "payment-approval" | "payment" | "crossing";

export type NameWaitLook = {
  waits: NameWait;
  hash: string;
  name: string;
  buyer: string;
  /** Where NAMEs are registered, and where Credits pay. */
  ethChain: ChainId;
  creditsChain: ChainId;
  /** What the bridge says of the crossing. */
  across: () => Promise<AcrossNameStatus>;
};

/**
 * Whether the registrar names `buyer` as the NAME's owner, as of `block` or the latest without one; throws when it can't be
 * read. A NAME nobody has is asked for first: the registrar answers who owns it with a revert, as a read that failed.
 */
async function isRegisteredTo(chainId: ChainId, name: string, buyer: string, block?: bigint): Promise<boolean> {
  const read = (functionName: "available" | "ownerOf", args: readonly unknown[]) => readContract({ chainId, address: landNetwork(chainId).nameRegistrar, abi: registrarAbi, functionName, args, block });
  if (await read("available", [name])) return false;
  return sameAddress((await read("ownerOf", [BigInt(nameTokenIdOf(name))])) as string, buyer);
}

/** How a registration on Ethereum went: the NAME is the buyer's. */
export const lookAtRegistration = (chainId: ChainId, hash: string, name: string, buyer: string): Promise<TxLook> => lookAt(chainId, hash, (block) => isRegisteredTo(chainId, name, buyer, block));

/** One look at what the purchase waits for (`useTxWatch`), read from the Shop's node, never through the wallet. */
export async function lookAtName({ waits, hash, name, buyer, ethChain, creditsChain, across }: NameWaitLook): Promise<TxLook> {
  const { nameController } = landNetwork(ethChain);
  switch (waits) {
    case "clearing":
      return lookAtClearing(ethChain, hash, buyer, nameController);
    case "approval":
      return lookAtApproval(ethChain, hash, buyer, nameController, NAME_PRICE_WEI);
    case "registration":
      return lookAtRegistration(ethChain, hash, name, buyer);
    case "payment-approval":
      return lookAtReceipt(creditsChain, hash);
    case "payment":
      // The block is the payment's chain's, and the NAME is on the other one.
      return lookAt(creditsChain, hash, () => isRegisteredTo(ethChain, name, buyer));
    case "crossing": {
      const [bridge, registered] = await Promise.all([bounded(across(), READ_TIMEOUT_MS).catch(() => null), bounded(isRegisteredTo(ethChain, name, buyer), READ_TIMEOUT_MS).catch(() => false)]);
      if (registered || (bridge?.status === "filled" && bridge.actionsSucceeded === true)) return "confirmed";
      // Filled with no word on the registration: the registrar is what tells.
      return bridge === null || bridge.status === "pending" || bridge.actionsSucceeded === null ? "waiting" : "reverted";
    }
  }
}
