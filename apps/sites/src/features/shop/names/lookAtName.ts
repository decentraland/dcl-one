import { landNetwork } from "@shop/land/contracts";
import { ERC721_ABI } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { NAME_PRICE_WEI } from "@shop/names/name";
import { lookAtReceipt, type TxLook } from "../market/components/useTxWatch";
import { readManaAllowance } from "../market/lib/mana";
import { readContract } from "../market/lib/rpc";
import { bounded, READ_TIMEOUT_MS } from "../market/lib/tx";
import { lookAtApproval, lookAtSale } from "../market/purchase/lookAtPurchase";
import { nameTokenIdOf, pollAcrossNameStatus } from "./names";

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
  acrossPoll?: Parameters<typeof pollAcrossNameStatus>[1];
};

/**
 * One look at it (`useTxWatch`), by its transaction or by its result: one the wallet sent again with another fee has
 * another hash, and the first never gets a receipt. Read from the Shop's node, never through the wallet.
 */
export async function lookAtName({ waits, hash, name, buyer, ethChain, creditsChain, acrossPoll }: NameWaitLook): Promise<TxLook> {
  const { nameRegistrar, nameController } = landNetwork(ethChain);
  const tokenId = nameTokenIdOf(name);
  const receipt = (chainId: ChainId) => lookAtReceipt(chainId, hash).catch((): TxLook => "waiting");
  const registered = () =>
    bounded(readContract({ chainId: ethChain, address: nameRegistrar, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(tokenId)] }), READ_TIMEOUT_MS).then(
      (owner) => typeof owner === "string" && sameAddress(owner, buyer),
      () => false,
    );
  switch (waits) {
    case "clearing": {
      const [sent, allowed] = await Promise.all([receipt(ethChain), bounded(readManaAllowance(ethChain, buyer, nameController), READ_TIMEOUT_MS).catch(() => null)]);
      return allowed === 0n ? "confirmed" : sent;
    }
    case "approval":
      return lookAtApproval(ethChain, hash, buyer, nameController, NAME_PRICE_WEI);
    case "registration":
      return lookAtSale(ethChain, hash, { contractAddress: nameRegistrar, tokenId }, buyer);
    case "payment-approval":
      return receipt(creditsChain);
    case "payment": {
      const [sent, owned] = await Promise.all([receipt(creditsChain), registered()]);
      return owned ? "confirmed" : sent;
    }
    case "crossing": {
      const [across, owned] = await Promise.all([pollAcrossNameStatus(hash, { ...acrossPoll, maxAttempts: 1, originChainId: creditsChain }), registered()]);
      if (owned || (across.status === "filled" && across.actionsSucceeded === true)) return "confirmed";
      // Filled with no word on the registration: the registrar is what tells.
      return across.status === "pending" || across.actionsSucceeded === null ? "waiting" : "reverted";
    }
  }
}
