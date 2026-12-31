import { encodeFunctionData, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { landNetwork } from "../../land/contracts";
import { registrarAbi } from "../../names/name";
import { RENTALS_ABI } from "../../land/rentalsAbi";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, ERC721_ABI, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "./contracts";
import { actionCall, actionGasLimit, ETHEREUM_ACTIONS, type EthereumAction, type EthereumActionArgs, type EthereumActionName } from "./ethereumActions";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import { checkEthereumPurchaseIntent, checkSendIntent, stepsOf, type EthereumPurchaseIntent, isRefusedContract, type OnChainTrade, type SendRequest, type SendStep } from "./sendIntent";

const CHAIN_ID = CHAIN.ETHEREUM;
const ACCOUNT = `0x${"a1".repeat(20)}` as Hex;
const OTHER = `0x${"c3".repeat(20)}` as Hex;
const LAND = landNetwork(CHAIN_ID).land.toLowerCase() as Hex;
const MANA = manaToken(CHAIN_ID).address.toLowerCase() as Hex;
const MARKETS = deployedOffChainMarketplaces(CHAIN_ID).map(({ address }) => address.toLowerCase());
const LATEST = latestOffChainMarketplace(CHAIN_ID).address.toLowerCase();
const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;

const listing = (over: Partial<OnChainTrade> = {}): OnChainTrade => ({
  signer: ACCOUNT,
  signature: `0x${"11".repeat(65)}`,
  checks: { uses: 1n, expiration: 1_800_003_600n, effective: 0n, salt: ZERO_WORD, contractSignatureIndex: 0n, signerSignatureIndex: 0n, allowedRoot: ZERO_WORD, allowedProof: [], externalChecks: [] },
  sent: [{ assetType: 3n, contractAddress: LAND, value: 7n, beneficiary: `0x${"00".repeat(20)}`, extra: "0x" }],
  received: [{ assetType: 1n, contractAddress: MANA, value: 5n * 10n ** 18n, beneficiary: ACCOUNT, extra: "0x" }],
  ...over,
});
const removal = (over: Partial<EthereumActionArgs["unlist"]> = {}): EthereumAction => ({ name: "unlist", args: { marketplace: MARKETS[0]!, token: { contract: LAND, tokenId: 7n }, trade: listing(), ...over } });
const removing = (trade: Partial<OnChainTrade>) => removal({ trade: listing(trade) });

const ORDER = `0x${"7a".repeat(32)}` as Hex;
const orderRemoval = (over: Partial<EthereumActionArgs["removeOrder"]> = {}): EthereumAction => ({ name: "removeOrder", args: { seller: ACCOUNT, marketplace: LEGACY_MARKETPLACE[CHAIN_ID]!.address, token: { contract: LAND, tokenId: 7n }, order: ORDER, ...over } });

const NET = landNetwork(CHAIN_ID);
const permission = (over: Partial<EthereumActionArgs["allowSales"]> = {}): EthereumAction => ({ name: "allowSales", args: { owner: ACCOUNT, collection: LAND, marketplace: LATEST, ...over } });
const renting = (over: Partial<EthereumActionArgs["allowRentals"]> = {}): EthereumAction => ({ name: "allowRentals", args: { owner: ACCOUNT, collection: LAND, ...over } });
const offer = (over: Partial<OnChainTrade> = {}): OnChainTrade => ({
  ...listing(),
  signer: OTHER,
  signature: `0x${"11".repeat(64)}1b`,
  sent: [{ assetType: 1n, contractAddress: MANA, value: 5n * 10n ** 18n, beneficiary: ACCOUNT, extra: "0x" }],
  received: [{ assetType: 3n, contractAddress: LAND, value: 7n, beneficiary: OTHER, extra: "0x" }],
  ...over,
});
const acceptance = (over: Partial<EthereumActionArgs["acceptOffer"]> = {}): EthereumAction => ({ name: "acceptOffer", args: { marketplace: MARKETS[0]!, token: { contract: LAND, tokenId: 7n }, price: 5n * 10n ** 18n, trade: offer(), ...over } });
const accepting = (trade: Partial<OnChainTrade>) => acceptance({ trade: offer(trade) });
const pays = offer().sent[0]!;
const takes = offer().received[0]!;

const RENTED = { lessor: ACCOUNT, contract: LAND, tokenId: 7n, until: 1_799_000_000n };
const withdrawing = (over: Partial<EthereumActionArgs["withdrawRental"]> = {}): EthereumAction => ({ name: "withdrawRental", args: { ...RENTED, index: 2n, expiresAt: 1_801_000_000n, ...over } });
const takingBack = (over: Partial<EthereumActionArgs["takeBack"]> = {}): EthereumAction => ({ name: "takeBack", args: { ...RENTED, ...over } });
/** What both refuse of a LAND: `make` is the action with it. */
const notOwn = (make: (over: Partial<typeof RENTED>) => EthereumAction): (readonly [string, EthereumAction, MismatchReason])[] => [
  ["somebody else's LAND", make({ lessor: OTHER }), "from"],
  ["no lessor", make({ lessor: "0x" }), "from"],
  ["a NAME", make({ contract: NET.nameRegistrar }), "venue"],
  ["MANA", make({ contract: MANA }), "venue"],
  ["a token id below zero", make({ tokenId: -1n }), "intent"],
  ["a token id past the contract's", make({ tokenId: 1n << 256n }), "intent"],
  ["a date below zero", make({ until: -1n }), "intent"],
];

const taking = (over: Partial<EthereumActionArgs["takeRecord"]> = {}): EthereumAction => ({ name: "takeRecord", args: { owner: ACCOUNT, token: { contract: NET.nameRegistrar, tokenId: 7n }, ...over } });

/** One row set per action: this doesn't compile while an entry of the table has none. */
const ROWS: { [N in EthereumActionName]: { good: EthereumAction; call: Hex; elsewhere: EthereumAction; refused: readonly (readonly [string, EthereumAction, MismatchReason])[] } } = {
  unlist: {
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
  removeOrder: {
    good: orderRemoval(),
    call: encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [LAND, 7n] }),
    elsewhere: orderRemoval({ marketplace: LATEST }),
    refused: [
      ["somebody else's listing", orderRemoval({ seller: OTHER }), "from"],
      ["the older marketplace of another chain", orderRemoval({ marketplace: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address }), "venue"],
      ["no collection", orderRemoval({ token: { contract: "0x", tokenId: 7n } }), "contract"],
      ["a token id below zero", orderRemoval({ token: { contract: LAND, tokenId: -1n } }), "intent"],
      ["a token id past the contract's", orderRemoval({ token: { contract: LAND, tokenId: 1n << 256n } }), "intent"],
      ["no order", orderRemoval({ order: ZERO_WORD }), "intent"],
      ["an order id that is none", orderRemoval({ order: "0x7a" }), "intent"],
    ],
  },
  withdrawRental: {
    good: withdrawing(),
    call: encodeFunctionData({ abi: RENTALS_ABI, functionName: "bumpAssetIndex", args: [LAND, 7n] }),
    elsewhere: withdrawing({ contract: landNetwork(CHAIN.SEPOLIA).land }),
    refused: [...notOwn(withdrawing), ["an index below zero", withdrawing({ index: -1n }), "intent"], ["a listing with no end", withdrawing({ expiresAt: 0n }), "intent"]],
  },
  takeBack: {
    good: takingBack(),
    call: encodeFunctionData({ abi: RENTALS_ABI, functionName: "claim", args: [[LAND], [7n]] }),
    elsewhere: takingBack({ contract: landNetwork(CHAIN.SEPOLIA).land }),
    refused: [...notOwn(takingBack), ["one that was never rented", takingBack({ until: 0n }), "intent"]],
  },
  allowSales: {
    good: permission(),
    call: encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [LATEST as Hex, true] }),
    elsewhere: permission({ collection: OTHER }),
    refused: [
      ["somebody else's tokens", permission({ owner: OTHER }), "from"],
      ["an operator that is no marketplace", permission({ marketplace: OTHER }), "approve"],
      ...MARKETS.filter((market) => market !== LATEST).map((market): [string, EthereumAction, MismatchReason] => [`the older marketplace ${market}`, permission({ marketplace: market }), "approve"]),
      ["the Rentals contract", permission({ marketplace: NET.rentals }), "approve"],
      ["a marketplace of another chain", permission({ marketplace: deployedOffChainMarketplaces(CHAIN.POLYGON)[0]!.address }), "approve"],
      ["NAMEs", permission({ collection: NET.nameRegistrar }), "venue"],
      ["MANA", permission({ collection: MANA }), "venue"],
    ],
  },
  allowRentals: {
    good: renting(),
    call: encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [NET.rentals as Hex, true] }),
    elsewhere: renting({ collection: landNetwork(CHAIN.SEPOLIA).land }),
    refused: [
      ["somebody else's LAND", renting({ owner: OTHER }), "from"],
      ["NAMEs", renting({ collection: NET.nameRegistrar }), "venue"],
      ["another collection", renting({ collection: OTHER }), "venue"],
      ["MANA", renting({ collection: MANA }), "venue"],
    ],
  },
  acceptOffer: {
    good: acceptance(),
    call: encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[offer()]] } as never),
    elsewhere: acceptance({ marketplace: OTHER }),
    refused: [
      ["the account's own offer", accepting({ signer: ACCOUNT }), "from"],
      ["one with no signature", accepting({ signature: "0x" }), "message"],
      ["one whose signature ends in 0, which the contract refuses", accepting({ signature: `0x${"11".repeat(64)}00` }), "message"],
      ["one with its signature's twin in the upper half", accepting({ signature: `0x${"11".repeat(32)}${"ee".repeat(32)}1b` }), "message"],
      ["one with a condition of its own", accepting({ checks: { ...offer().checks, externalChecks: [{ contractAddress: OTHER, selector: "0x00000000", value: "0x", required: true }] } }), "externalChecks"],
      ["one for named accounts", accepting({ checks: { ...offer().checks, allowedRoot: `0x${"01".repeat(32)}` } }), "allowedRoot"],
      ["one with a proof", accepting({ checks: { ...offer().checks, allowedProof: [`0x${"02".repeat(32)}`] } }), "allowedRoot"],
      ["one that can be taken twice", accepting({ checks: { ...offer().checks, uses: 2n } }), "uses"],
      ["a NAME", acceptance({ token: { contract: NET.nameRegistrar, tokenId: 7n }, trade: offer({ received: [{ ...takes, contractAddress: NET.nameRegistrar as Hex }] }) }), "contract"],
      ["another price than the reviewed one", accepting({ sent: [{ ...pays, value: 4n * 10n ** 18n }] }), "sent"],
      ["one that pays nothing", acceptance({ price: 0n, trade: offer({ sent: [{ ...pays, value: 0n }] }) }), "sent"],
      ["one that pays somebody else", accepting({ sent: [{ ...pays, beneficiary: OTHER }] }), "sent"],
      ["one that pays in another token", accepting({ sent: [{ ...pays, contractAddress: OTHER }] }), "sent"],
      ["one priced in USD", accepting({ sent: [{ ...pays, assetType: 2n }] }), "sent"],
      ["one with a second payment", accepting({ sent: [pays, pays] }), "sent"],
      ["another token of the collection", accepting({ received: [{ ...takes, value: 8n }] }), "received"],
      ["one that takes two tokens", accepting({ received: [takes, { ...takes, value: 8n }] }), "received"],
      ["one that takes MANA too", accepting({ received: [takes, { ...pays, beneficiary: OTHER }] }), "received"],
      ["one that gives the token to a third account", accepting({ received: [{ ...takes, beneficiary: `0x${"d4".repeat(20)}` }] }), "received"],
    ],
  },
  takeRecord: {
    good: taking(),
    call: encodeFunctionData({ abi: registrarAbi, functionName: "reclaim", args: [7n, ACCOUNT] }),
    elsewhere: taking({ token: { contract: landNetwork(CHAIN.SEPOLIA).nameRegistrar, tokenId: 7n } }),
    refused: [
      ["it for somebody else", taking({ owner: OTHER }), "from"],
      ["LAND", taking({ token: { contract: LAND, tokenId: 7n } }), "venue"],
      ["the NAMEs' controller", taking({ token: { contract: NET.nameController, tokenId: 7n } }), "venue"],
      ["a token id below zero", taking({ token: { contract: NET.nameRegistrar, tokenId: -1n } }), "intent"],
      ["a token id past the contract's", taking({ token: { contract: NET.nameRegistrar, tokenId: 1n << 256n } }), "intent"],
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
    expect(actionCall(rows.good, CHAIN_ID, ACCOUNT)).toEqual({ to: entry.contract(rows.good.args as never), data: rows.call, value: 0n });
    expect(rows.call.slice(0, 10)).toBe(entry.selector);
    expect(actionGasLimit(rows.good, "osaka")).toBeGreaterThan(0n);
    expect(actionGasLimit(rows.good, "amsterdam")).toBeGreaterThanOrEqual(actionGasLimit(rows.good, "osaka"));
  });

  it("should go to a contract of the book alone", () => {
    expect(entry.contracts(CHAIN_ID).length).toBeGreaterThan(0);
    for (const contract of entry.contracts(CHAIN_ID)) expect(isRefusedContract(contract)).toBe(true);
    expect(reason(() => actionCall(rows.elsewhere, CHAIN_ID, ACCOUNT))).toBe("venue");
  });

  it("should refuse another account", () => {
    expect(reason(() => actionCall(rows.good, CHAIN_ID, OTHER))).not.toBe("passed");
  });

  it.each(rows.refused)("should refuse %s", (_, action, why) => {
    expect(reason(() => actionCall(action, CHAIN_ID, ACCOUNT))).toBe(why);
  });
});

it("should let taking a listing down use at most 150,000 gas under Osaka's rules, one signed or an older one", () => {
  expect([ETHEREUM_ACTIONS.unlist.gasLimit.osaka, ETHEREUM_ACTIONS.removeOrder.gasLimit.osaka]).toEqual([150_000n, 150_000n]);
});

/** The table under the bound sender's own check, which every action goes through. */
describe.each(Object.keys(ETHEREUM_ACTIONS) as EthereumActionName[])("an intent of the action %s", (name) => {
  const { good } = ROWS[name];
  const ceiling = ETHEREUM_ACTIONS[name].gasLimit.amsterdam;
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

  it("should be confirmed up to its own tip and no higher", () => {
    // Only what takes a token out of the account may outbid an earlier send of it.
    const most = name === "acceptOffer" ? 6_000_000_000n : 3_000_000_000n;
    const tipped = (tip: bigint) => reason(() => checkEthereumPurchaseIntent(intent({ fee: { ...intent().fee, maxPriorityFeePerGas: tip } }), CHAIN_ID, 1_800_000_000_000));
    expect([tipped(most), tipped(most + 1n)]).toEqual(["passed", "fee"]);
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

describe("a LAND in the Rentals contract", () => {
  it.each([["withdraw the listings of", withdrawing], ["take back", takingBack]] as const)("should %s an Estate as a parcel", (_, make) => {
    const estate = make({ contract: NET.estate });
    expect(actionCall(estate, CHAIN_ID, ACCOUNT).to).toBe(NET.rentals.toLowerCase());
    expect(actionCall(estate, CHAIN_ID, ACCOUNT).data).toContain(NET.estate.slice(2).toLowerCase());
  });

  it("should withdraw the listings of one that was never rented", () => {
    expect(reason(() => actionCall(withdrawing({ until: 0n, index: 0n }), CHAIN_ID, ACCOUNT))).toBe("passed");
  });
});

describe("a name that isn't in the table", () => {
  it.each(["burn", "toString", "__proto__", ""])("should be refused: %j", (name) => {
    expect(reason(() => actionCall({ ...removal(), name } as never, CHAIN_ID, ACCOUNT))).toBe("venue");
  });
});
