// from: shop@94584a5c:app/src/lib/names.ts (direct Ethereum MANA registration)
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.

import { encodeFunctionData, erc20Abi, parseAbi, type Hex } from "viem";
import { landNetwork } from "../land/contracts";
import { readContract, type ChainReader } from "../land/read";
import { AllowanceClearedError, clearsFirst } from "../market/lib/allowance";
import { evmAddress } from "../model/address";
import type { ChainId } from "../model/chain";
import { assertReviewLive, type ReviewToken } from "../model/review";
import { NAME_PRICE_WEI, registrarAbi, validateName } from "./name";

export const controllerAbi = parseAbi([
  "function PRICE() view returns (uint256)",
  "function acceptedToken() view returns (address)",
  "function registrar() view returns (address)",
  "function register(string _name, address _beneficiary)",
]);

export class NameControllerChangedError extends Error {
  override name = "NameControllerChangedError";
  constructor() {
    super("The NAME controller configuration has changed. Registration is unavailable.");
  }
}

export class NameTakenError extends Error {
  override name = "NameTakenError";
  constructor() {
    super("This NAME has already been registered. Choose another.");
  }
}

export class InsufficientManaError extends Error {
  override name = "InsufficientManaError";
  constructor(
    readonly balance: bigint,
    readonly required: bigint,
  ) {
    super("Your wallet does not hold enough MANA on Ethereum to register this NAME.");
  }
}

/** The direct wallet calls a registrar purchase can make, with zero native value. `clear` takes the controller's allowance to zero. */
export function nameManaCalls(chainId: ChainId, name: string, account: string) {
  if (name !== name.trim() || !validateName(name).ok) throw new Error("Choose 2-15 letters or numbers for your NAME.");
  const buyer = evmAddress(account);
  const network = landNetwork(chainId);
  const allow = (amount: bigint) => ({ to: network.mana, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [network.nameController, amount] }) });
  return {
    clear: allow(0n),
    approve: allow(NAME_PRICE_WEI),
    register: {
      to: network.nameController,
      data: encodeFunctionData({ abi: controllerAbi, functionName: "register", args: [name, buyer] }),
    },
  };
}

/** Check the contract identities and the fixed token price, including when restoring a web purchase. */
export async function checkNameController(chainId: ChainId, reader: ChainReader): Promise<void> {
  const network = landNetwork(chainId);
  if (reader.chainId !== chainId) throw new NameControllerChangedError();
  const [price, token, registrar] = await Promise.all([
    readContract<bigint>(reader, network.nameController, controllerAbi, "PRICE", []),
    readContract<string>(reader, network.nameController, controllerAbi, "acceptedToken", []),
    readContract<string>(reader, network.nameController, controllerAbi, "registrar", []),
  ]);
  if (token.toLowerCase() !== network.mana || registrar.toLowerCase() !== network.nameRegistrar || price !== NAME_PRICE_WEI) {
    throw new NameControllerChangedError();
  }
}

export interface NameManaPurchase {
  chainId: ChainId;
  buyer: string;
  name: string;
  reader: ChainReader;
}

export async function readNameManaTerms({ chainId, buyer, name, reader }: NameManaPurchase) {
  if (reader.chainId !== chainId) throw new NameControllerChangedError();
  const network = landNetwork(chainId);
  if (!(await readContract<boolean>(reader, network.nameRegistrar, registrarAbi, "available", [name]))) throw new NameTakenError();
  const [balance, allowance] = await Promise.all([
    readContract<bigint>(reader, network.mana, erc20Abi, "balanceOf", [buyer]),
    readContract<bigint>(reader, network.mana, erc20Abi, "allowance", [buyer, network.nameController]),
  ]);
  return { balance, allowance };
}

/**
 * Resume a known registration or submit the purchase. The host checks the wallet at handoff and observes its approval.
 * An allowance that is set but short is cleared first (`../market/lib/allowance`), and what stops the purchase between
 * that and the new approval throws `AllowanceClearedError`. One still confirming (`TxPendingError`, by its name: each
 * host has its own) is thrown as it is, with its hash.
 */
export async function submitNameWithMana(
  purchase: NameManaPurchase,
  review: ReviewToken,
  send: (step: "clear" | "approve" | "register", call: { to: string; data: Hex }) => Promise<string>,
  confirmApproval: (hash: string, step: "clear" | "approve") => Promise<void>,
  pendingRegistration?: () => string | null,
): Promise<string> {
  const calls = nameManaCalls(purchase.chainId, purchase.name, purchase.buyer);
  await checkNameController(purchase.chainId, purchase.reader);
  const pending = pendingRegistration?.();
  if (pending) return pending;
  const { balance, allowance } = await readNameManaTerms(purchase);
  if (balance < NAME_PRICE_WEI) throw new InsufficientManaError(balance, NAME_PRICE_WEI);
  if (allowance < NAME_PRICE_WEI) {
    const allow = async (step: "clear" | "approve") => {
      assertReviewLive(review);
      await confirmApproval(await send(step, calls[step]), step);
    };
    const clears = clearsFirst(purchase.chainId, allowance);
    if (clears) await allow("clear");
    try {
      await allow("approve");
    } catch (e) {
      throw clears && (e as { name?: string } | null)?.name !== "TxPendingError" ? new AllowanceClearedError(e) : e;
    }
  }
  assertReviewLive(review);
  return send("register", calls.register);
}
