import { encodeFunctionData, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { landNetwork } from "../../land/contracts";
import { deployedOffChainMarketplaces, manaToken, MARKETPLACE_ABI } from "./contracts";
import { actionCall, actionGasCeiling, ETHEREUM_ACTIONS, type EthereumAction, type EthereumActionArgs, type EthereumActionName } from "./ethereumActions";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import { checkEthereumPurchaseIntent, checkSendIntent, stepsOf, type EthereumPurchaseIntent, type OnChainTrade, type SendRequest, type SendStep } from "./sendIntent";

const CHAIN_ID = CHAIN.ETHEREUM;
const ACCOUNT = `0x${"a1".repeat(20)}` as Hex;
const OTHER = `0x${"c3".repeat(20)}` as Hex;
const LAND = landNetwork(CHAIN_ID).land.toLowerCase() as Hex;
const MANA = manaToken(CHAIN_ID).address.toLowerCase() as Hex;
const MARKETS = deployedOffChainMarketplaces(CHAIN_ID).map(({ address }) => address.toLowerCase());
const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;

const listing = (over: Partial<OnChainTrade> = {}): OnChainTrade => ({
  signer: ACCOUNT,
  signature: `0x${"11".repeat(65)}`,
  checks: { uses: 1n, expiration: 1_800_003_600n, effective: 0n, salt: ZERO_WORD, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: ZERO_WORD, allowedProof: [], externalChecks: [] },
  sent: [{ assetType: 3n, contractAddress: LAND, value: 7n, beneficiary: `0x${"00".repeat(20)}`, extra: "0x" }],
  received: [{ assetType: 1n, contractAddress: MANA, value: 5n * 10n ** 18n, beneficiary: ACCOUNT, extra: "0x" }],
  ...over,
});
const removal = (over: Partial<EthereumActionArgs["removeListing"]> = {}): EthereumAction => ({ name: "removeListing", args: { marketplace: MARKETS[0]!, token: { contract: LAND, tokenId: 7n }, trade: listing(), ...over } });
const removing = (trade: Partial<OnChainTrade>) => removal({ trade: listing(trade) });

/** One row set per action: this doesn't compile while an entry of the table has none. */
const ROWS: { [N in EthereumActionName]: { good: EthereumAction; call: Hex; elsewhere: EthereumAction; refused: readonly (readonly [string, EthereumAction, MismatchReason])[] } } = {
  removeListing: {
    good: removal(),
    call: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[listing()]] } as never),
    elsewhere: removal({ marketplace: OTHER }),
    refused: [
      ["someone else's listing", removing({ signer: OTHER }), "from"],
      ["one with no signature", removing({ signature: "0x" }), "message"],
      ["another token of the collection", removing({ sent: [{ ...listing().sent[0]!, value: 8n }] }), "sent"],
      ["a token of another contract", removing({ sent: [{ ...listing().sent[0]!, contractAddress: OTHER }] }), "sent"],
      ["a new item of a collection, not a token", removing({ sent: [{ ...listing().sent[0]!, assetType: 4n }] }), "sent"],
      ["one that gives two tokens", removing({ sent: [listing().sent[0]!, { ...listing().sent[0]!, value: 8n }] }), "sent"],
      ["one that gives nothing", removing({ sent: [] }), "sent"],
      ["an offer, which gives MANA for the token", removing({ sent: listing().received, received: listing().sent }), "sent"],
      ["one priced in another token", removing({ received: [{ ...listing().received[0]!, contractAddress: OTHER }] }), "received"],
      ["a swap for another NFT", removing({ received: [listing().sent[0]!] }), "received"],
      ["one with two prices", removing({ received: [listing().received[0]!, listing().received[0]!] }), "received"],
    ],
  },
};

function reason(run: () => unknown): MismatchReason | "passed" {
  try {
    run();
    return "passed";
  } catch (e) {
    if (e instanceof IntentMismatchError) return e.reason;
    throw e;
  }
}

describe.each(Object.keys(ETHEREUM_ACTIONS) as EthereumActionName[])("the action %s", (name) => {
  const rows = ROWS[name];
  const entry = ETHEREUM_ACTIONS[name];

  it("should send its one call, to its contract, with no ETH", () => {
    expect(actionCall(rows.good, CHAIN_ID, ACCOUNT)).toEqual({ to: entry.contract(rows.good.args), data: rows.call, value: 0n });
    expect(rows.call.slice(0, 10)).toBe(entry.selector);
    expect(actionGasCeiling(rows.good)).toBeGreaterThan(0n);
  });

  it("should go to a contract of the book alone", () => {
    expect(entry.contracts(CHAIN_ID).length).toBeGreaterThan(0);
    expect(reason(() => actionCall(rows.elsewhere, CHAIN_ID, ACCOUNT))).toBe("venue");
  });

  it("should refuse another account", () => {
    expect(reason(() => actionCall(rows.good, CHAIN_ID, OTHER))).not.toBe("passed");
  });

  it.each(rows.refused)("should refuse %s", (_, action, why) => {
    expect(reason(() => actionCall(action, CHAIN_ID, ACCOUNT))).toBe(why);
  });
});

/** The table under the bound sender's own check, which every action goes through. */
describe.each(Object.keys(ETHEREUM_ACTIONS) as EthereumActionName[])("an intent of the action %s", (name) => {
  const { good } = ROWS[name];
  const ceiling = ETHEREUM_ACTIONS[name].gasCeiling;
  const intent = (over: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent => ({
    kind: "ethereumPurchase",
    account: ACCOUNT,
    chainId: CHAIN_ID,
    venue: { kind: "action", action: good },
    approve: null,
    fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: null, buy: ceiling } },
    clock: null,
    ...over,
  });
  const { to, data } = actionCall(good, CHAIN_ID, ACCOUNT);
  const tx = (over: Partial<SendRequest> = {}): SendRequest => ({ chainId: CHAIN_ID, from: ACCOUNT, to, data, value: 0n, gas: ceiling, maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, ...over });
  const check = (i: EthereumPurchaseIntent, t = tx(), spent: SendStep[] = []) => reason(() => checkSendIntent(i, t, new Set(spent), CHAIN_ID, 1_800_000_000_000));

  it.each(ROWS[name].refused)("should not be confirmed for %s", (_, action, why) => {
    expect(reason(() => checkEthereumPurchaseIntent(intent({ venue: { kind: "action", action } }), CHAIN_ID, 1_800_000_000_000))).toBe(why);
  });

  it("should be its one call, once", () => {
    expect(stepsOf(intent())).toEqual(["buy"]);
    expect(checkSendIntent(intent(), tx(), new Set(), CHAIN_ID, 1_800_000_000_000)).toBe("buy");
    expect(check(intent(), tx(), ["buy"])).toBe("step");
  });

  it.each<[string, Partial<SendRequest>, MismatchReason]>([
    ["any ETH", { value: 1n }, "value"],
    ["another contract", { to: OTHER }, "to"],
    ["MANA", { to: MANA }, "to"],
    ["another call", { data: `${data.slice(0, -2)}${data.endsWith("00") ? "01" : "00"}` as Hex }, "call"],
    ["more after the call", { data: `${data}00` as Hex }, "call"],
    ["more gas than was confirmed", { gas: ceiling + 1n }, "fee"],
    ["another account", { from: OTHER }, "from"],
  ])("should refuse a transaction with %s", (_, over, why) => {
    expect(check(intent(), tx(over))).toBe(why);
  });

  it.each<[string, Partial<EthereumPurchaseIntent>, MismatchReason]>([
    ["an approval of MANA", { approve: { token: MANA, spender: to, amount: 0n, reset: false } }, "approve"],
    ["more gas than its ceiling", { fee: { ...intent().fee, gas: { approve: null, buy: ceiling + 1n } } }, "fee"],
    ["gas for a step before it", { fee: { ...intent().fee, gas: { approve: 1n, buy: ceiling } } }, "fee"],
    ["a clock it has no use for", { clock: { chain: 1n, device: 1 } }, "intent"],
    ["an action of another account", { account: OTHER }, "from"],
  ])("should refuse one with %s", (_, over, why) => {
    expect(check(intent(over), tx("account" in over ? { from: OTHER } : {}))).toBe(why);
  });
});

describe("taking a listing down", () => {
  it.each(MARKETS)("should do it on the marketplace it was signed for: %s", (marketplace) => {
    expect(actionCall(removal({ marketplace }), CHAIN_ID, ACCOUNT).to).toBe(marketplace);
  });

  it("should take one priced in USD, and one that ran out", () => {
    expect(reason(() => actionCall(removing({ received: [{ ...listing().received[0]!, assetType: 2n }] }), CHAIN_ID, ACCOUNT))).toBe("passed");
    expect(reason(() => actionCall(removing({ checks: { ...listing().checks, expiration: 1n } }), CHAIN_ID, ACCOUNT))).toBe("passed");
  });
});

describe("a name that isn't in the table", () => {
  it.each(["burn", "toString", "__proto__", ""])("should be refused: %j", (name) => {
    expect(reason(() => actionCall({ ...removal(), name } as never, CHAIN_ID, ACCOUNT))).toBe("venue");
  });
});
