import { encodeFunctionData, type Hex } from "viem";
import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { landNetwork } from "../../land/contracts";
import { NAME_PRICE_WEI, registrarAbi } from "../../names/name";
import { deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, LEGACY_ACCEPT_BID_ABI, LEGACY_BID, LEGACY_MARKETPLACE, manaToken, MARKETPLACE_ABI } from "./contracts";
import { IntentMismatchError, type MismatchReason } from "./intentParts";
import { RENTALS_ABI } from "../../land/rentalsAbi";
import {
  approveCallData,
  checkEthereumPurchaseIntent,
  checkSendIntent,
  isOperator,
  isRefusedContract,
  MAX_PRIORITY_FEE_PER_GAS,
  MAX_TRANSFER_PRIORITY_FEE_PER_GAS,
  maxPriorityFee,
  OFFERS_CEILING,
  resetCallData,
  stepsOf,
  readSendRequest,
  sendRequestParams,
  venueCallData,
  venueContract,
  type EthereumPurchaseIntent,
  type EthereumVenue,
  type OnChainListing,
  type OnChainTrade,
  type SendRequest,
  type SendStep,
} from "./sendIntent";
import { rentGasLimit, TRANSFER_GAS_LIMIT } from "./gasLimits";

const CHAIN_ID = CHAIN.ETHEREUM;
const ACCOUNT = `0x${"a1".repeat(20)}`;
const SELLER = `0x${"b2".repeat(20)}` as Hex;
const OTHER = `0x${"c3".repeat(20)}` as Hex;
const NOW = 1_800_000_000_000;
const LAND = landNetwork(CHAIN_ID).land.toLowerCase();
const ESTATE = landNetwork(CHAIN_ID).estate.toLowerCase();
const CONTROLLER = landNetwork(CHAIN_ID).nameController.toLowerCase();
const MANA = manaToken(CHAIN_ID).address.toLowerCase();
const LEGACY = LEGACY_MARKETPLACE[CHAIN_ID]!.address.toLowerCase();
const TRADES = deployedOffChainMarketplaces(CHAIN_ID)[0]!.address.toLowerCase();
const PRICE = 5n * 10n ** 18n;
const FINGERPRINT = `0x${"f0".repeat(32)}` as Hex;
const ORDER = { id: `0x${"01".repeat(32)}` as Hex, seller: SELLER };

function trade(overrides: Partial<OnChainTrade> = {}): OnChainTrade {
  return {
    signer: SELLER,
    signature: `0x${"11".repeat(65)}`,
    checks: {
      uses: 1n,
      expiration: BigInt(NOW / 1000 + 3600),
      effective: 0n,
      salt: `0x${"00".repeat(32)}`,
      contractSignatureIndex: 0n,
      signerSignatureIndex: 0n,
      allowedRoot: `0x${"00".repeat(32)}`,
      allowedProof: [],
      externalChecks: [],
    },
    sent: [{ assetType: 3n, contractAddress: LAND as Hex, value: 7n, beneficiary: ACCOUNT as Hex, extra: "0x" }],
    received: [{ assetType: 1n, contractAddress: MANA as Hex, value: PRICE, beneficiary: SELLER, extra: "0x" }],
    ...overrides,
  };
}

const VENUES: Record<"legacy" | "estate" | "trade" | "name", EthereumVenue> = {
  legacy: { kind: "legacy", marketplace: LEGACY, nft: LAND, tokenId: 7n, price: PRICE, fingerprint: null, order: ORDER },
  estate: { kind: "legacy", marketplace: LEGACY, nft: ESTATE, tokenId: 3n, price: PRICE, fingerprint: FINGERPRINT, order: ORDER },
  trade: { kind: "trade", marketplace: TRADES, nft: { contract: LAND, tokenId: 7n }, trade: trade(), manaCap: PRICE },
  name: { kind: "name", controller: CONTROLLER, name: "juanito" },
};

function intent(venue: EthereumVenue, overrides: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent {
  const spender = venueContract({ venue });
  const amount = venue.kind === "legacy" ? venue.price : venue.kind === "name" ? NAME_PRICE_WEI : PRICE;
  return {
    kind: "ethereumPurchase",
    account: ACCOUNT,
    chainId: CHAIN_ID,
    venue,
    approve: { token: MANA, spender, amount, reset: false },
    fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 300_000n } },
    clock: venue.kind === "trade" ? { chain: BigInt(NOW / 1000), device: NOW } : null,
    ...overrides,
  };
}

function reason(run: () => unknown): MismatchReason | "passed" {
  try {
    run();
    return "passed";
  } catch (e) {
    if (e instanceof IntentMismatchError) return e.reason;
    throw e;
  }
}

function request(i: EthereumPurchaseIntent, step: SendStep, overrides: Partial<SendRequest> = {}): SendRequest {
  return {
    chainId: CHAIN_ID,
    from: ACCOUNT,
    to: step === "approve" ? i.approve!.token : venueContract(i),
    data: step === "approve" ? approveCallData(i)! : venueCallData(i),
    value: 0n,
    gas: step === "approve" ? i.fee.gas.approve! : i.fee.gas.buy,
    maxFeePerGas: i.fee.maxFeePerGas,
    maxPriorityFeePerGas: i.fee.maxPriorityFeePerGas,
    ...overrides,
  };
}

describe("checkEthereumPurchaseIntent", () => {
  describe("when the intent is a book venue with the venue's own allowance", () => {
    it.each(Object.entries(VENUES))("should accept a %s purchase", (_, venue) => {
      expect(reason(() => checkEthereumPurchaseIntent(intent(venue), CHAIN_ID, NOW))).toBe("passed");
    });

    it("should accept a purchase with no approve when the allowance already covers it", () => {
      const fee = { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: null, buy: 300_000n } };
      expect(reason(() => checkEthereumPurchaseIntent(intent(VENUES.legacy, { approve: null, fee }), CHAIN_ID, NOW))).toBe("passed");
    });
  });

  describe("when the chain is not this build's", () => {
    it("should refuse it as the chain", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent(VENUES.legacy), CHAIN.SEPOLIA, NOW))).toBe("chain");
    });
  });

  describe("when the approve is not exactly the venue's amount to the venue", () => {
    it.each(Object.entries(VENUES))("should refuse a %s approve above the venue's amount", (_, venue) => {
      const i = intent(venue);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, amount: i.approve!.amount + 1n } }, CHAIN_ID, NOW))).toBe("approve");
    });

    it.each(Object.entries(VENUES))("should refuse a %s approve below the venue's amount", (_, venue) => {
      const i = intent(venue);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, amount: i.approve!.amount - 1n } }, CHAIN_ID, NOW))).toBe("approve");
    });

    it("should refuse an approve of another spender", () => {
      const i = intent(VENUES.legacy);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, spender: OTHER } }, CHAIN_ID, NOW))).toBe("approve");
    });

    it("should refuse an approve of another token", () => {
      const i = intent(VENUES.legacy);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, token: OTHER } }, CHAIN_ID, NOW))).toBe("approve");
    });

    it("should hold a USD-pegged trade's approve to the cap the review showed", () => {
      const pegged = trade({ received: [{ assetType: 2n, contractAddress: MANA as Hex, value: 10n ** 18n, beneficiary: SELLER, extra: "0x" }] });
      const venue: EthereumVenue = { ...VENUES.trade, trade: pegged, manaCap: 6n * 10n ** 18n } as EthereumVenue;
      const i = intent(venue);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, amount: 6n * 10n ** 18n } }, CHAIN_ID, NOW))).toBe("passed");
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, approve: { ...i.approve!, amount: 10n ** 18n } }, CHAIN_ID, NOW))).toBe("approve");
    });
  });

  describe("when a trade is not shaped as a resale of the reviewed NFT for one MANA payment", () => {
    const withTrade = (t: OnChainTrade) => intent({ ...VENUES.trade, trade: t } as EthereumVenue);

    it("should take an Estate only with the fingerprint its seller signed for", () => {
      const estate = (extra: OnChainTrade["sent"][number]["extra"]) =>
        intent({ ...VENUES.trade, nft: { contract: ESTATE, tokenId: 3n }, trade: trade({ sent: [{ ...trade().sent[0]!, contractAddress: ESTATE as `0x${string}`, value: 3n, extra }] }) } as EthereumVenue);
      expect(reason(() => checkEthereumPurchaseIntent(estate(FINGERPRINT), CHAIN_ID, NOW))).toBe("passed");
      expect(reason(() => checkEthereumPurchaseIntent(estate("0x"), CHAIN_ID, NOW))).toBe("sent");
    });
    const base = trade();

    it("should refuse an extra sent asset", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, sent: [...base.sent, base.sent[0]!] }), CHAIN_ID, NOW))).toBe("sent");
    });

    it("should refuse a sent asset that is not the reviewed NFT", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, sent: [{ ...base.sent[0]!, value: 8n }] }), CHAIN_ID, NOW))).toBe("sent");
    });

    it("should refuse a sent asset to a foreign beneficiary", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, sent: [{ ...base.sent[0]!, beneficiary: OTHER }] }), CHAIN_ID, NOW))).toBe("sent");
    });

    it("should refuse an extra received asset", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, received: [...base.received, base.received[0]!] }), CHAIN_ID, NOW))).toBe("received");
    });

    it("should refuse an NFT in what the trade receives", () => {
      const nft = { assetType: 3n, contractAddress: LAND as Hex, value: 9n, beneficiary: SELLER, extra: "0x" as Hex };
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, received: [nft] }), CHAIN_ID, NOW))).toBe("received");
    });

    it("should refuse a received NFT that names MANA's contract", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, received: [{ ...base.received[0]!, assetType: 3n }] }), CHAIN_ID, NOW))).toBe("received");
    });

    it("should refuse a cap that differs from a MANA leg", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.trade, manaCap: PRICE + 1n } as EthereumVenue, { approve: { token: MANA, spender: TRADES, amount: PRICE, reset: false } }), CHAIN_ID, NOW))).toBe("received");
    });

    it("should refuse a payment in another token", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, received: [{ ...base.received[0]!, contractAddress: OTHER }] }), CHAIN_ID, NOW))).toBe("received");
    });

    it("should refuse a trade the account signed itself", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, signer: ACCOUNT as Hex }), CHAIN_ID, NOW))).toBe("from");
    });

    it("should take a used NAME's trade", () => {
      const contract = landNetwork(CHAIN_ID).nameRegistrar;
      const used = { ...base, sent: [{ ...base.sent[0]!, contractAddress: contract as Hex }] };
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.trade, nft: { contract, tokenId: 7n }, trade: used } as EthereumVenue), CHAIN_ID, NOW))).toBe("passed");
    });

    it("should refuse an expired trade", () => {
      expect(reason(() => checkEthereumPurchaseIntent(withTrade({ ...base, checks: { ...base.checks, expiration: BigInt(NOW / 1000) } }), CHAIN_ID, NOW))).toBe("expiration");
    });

    it("should refuse a marketplace outside the book", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.trade, marketplace: OTHER } as EthereumVenue), CHAIN_ID, NOW))).toBe("venue");
    });
  });

  describe("when a legacy order is not the book's marketplace selling a token", () => {
    it("should refuse another marketplace", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.legacy, marketplace: OTHER } as EthereumVenue), CHAIN_ID, NOW))).toBe("venue");
    });

    it.each([
      ["MANA", MANA],
      ["the marketplace", LEGACY],
      ["the NAMEs' controller", CONTROLLER],
      ["the account", ACCOUNT],
    ])("should refuse %s as the token", (_, nft) => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.legacy, nft } as EthereumVenue), CHAIN_ID, NOW))).toBe("contract");
    });

    it("should take a used NAME's order", () => {
      const nft = landNetwork(CHAIN_ID).nameRegistrar.toLowerCase();
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.legacy, nft } as EthereumVenue), CHAIN_ID, NOW))).toBe("passed");
    });

    it.each([
      ["no order", undefined],
      ["an order whose seller nobody read", { id: ORDER.id }],
      ["an ID that isn't the marketplace's", { ...ORDER, id: "order-1" as Hex }],
      ["the ID of no order", { ...ORDER, id: `0x${"00".repeat(32)}` as Hex }],
    ])("should refuse one held to %s", (_, order) => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.legacy, order } as EthereumVenue), CHAIN_ID, NOW))).toBe("intent");
    });

    it("should refuse an Estate without the fingerprint read on open", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.estate, fingerprint: null } as EthereumVenue), CHAIN_ID, NOW))).toBe("intent");
    });

    it("should refuse a fingerprint on anything but an Estate", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.legacy, fingerprint: FINGERPRINT } as EthereumVenue), CHAIN_ID, NOW))).toBe("intent");
    });
  });

  describe("when a NAME is not the book's controller registering a valid NAME", () => {
    it("should refuse another controller", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.name, controller: OTHER } as EthereumVenue), CHAIN_ID, NOW))).toBe("venue");
    });

    it("should refuse an invalid NAME", () => {
      expect(reason(() => checkEthereumPurchaseIntent(intent({ ...VENUES.name, name: "has space" } as EthereumVenue), CHAIN_ID, NOW))).toBe("intent");
    });
  });

  describe("when the fee terms are out of bounds", () => {
    it("should refuse a tip above the bound", () => {
      const i = intent(VENUES.legacy);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, fee: { ...i.fee, maxPriorityFeePerGas: 3_000_000_001n } }, CHAIN_ID, NOW))).toBe("fee");
    });

    it("should refuse a tip above the most per gas", () => {
      const i = intent(VENUES.legacy);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, fee: { ...i.fee, maxFeePerGas: 1n, maxPriorityFeePerGas: 2n } }, CHAIN_ID, NOW))).toBe("fee");
    });

    it("should refuse an approve with no gas of its own", () => {
      const i = intent(VENUES.legacy);
      expect(reason(() => checkEthereumPurchaseIntent({ ...i, fee: { ...i.fee, gas: { approve: null, buy: 1n } } }, CHAIN_ID, NOW))).toBe("fee");
    });
  });
});

describe("a trade's dates", () => {
  const HOUR = 3_600_000;
  const seconds = (ms: number) => BigInt(ms / 1000);
  const dated = (checks: Partial<OnChainTrade["checks"]>) => ({ ...VENUES.trade, trade: trade({ checks: { ...trade().checks, ...checks } }) }) as EthereumVenue;
  /** Checked when this device says `now`, after a review at the block of `NOW` while it said `device`. */
  const check = (venue: EthereumVenue, device: number, now = device) => reason(() => checkEthereumPurchaseIntent(intent(venue, { clock: { chain: seconds(NOW), device } }), CHAIN_ID, now));

  it.each([
    ["a year ahead", NOW + 365 * 24 * HOUR],
    ["a year behind", NOW - 365 * 24 * HOUR],
  ])("should go by the chain's clock when this device's is %s", (_, device) => {
    expect(check(dated({ expiration: seconds(NOW + HOUR), effective: seconds(NOW) }), device)).toBe("passed");
    expect(check(dated({ expiration: seconds(NOW) }), device)).toBe("expiration");
    expect(check(dated({ effective: seconds(NOW) + 1n }), device)).toBe("checks");
  });

  it("should count the time since the review", () => {
    const device = NOW + 365 * 24 * HOUR;
    const venue = dated({ expiration: seconds(NOW + HOUR) });
    expect(check(venue, device, device + HOUR - 1)).toBe("passed");
    expect(check(venue, device, device + HOUR)).toBe("expiration");
    expect(check(dated({ effective: seconds(NOW + HOUR - 1000) }), device, device + HOUR - 1000)).toBe("passed");
  });

  it("should never go back before the review's block when this device's clock is set back", () => {
    expect(check(dated({ expiration: seconds(NOW) }), NOW, NOW - HOUR)).toBe("expiration");
  });

  it("should refuse a trade without the chain's clock, and one for anything else", () => {
    expect(reason(() => checkEthereumPurchaseIntent(intent(VENUES.trade, { clock: null }), CHAIN_ID, NOW))).toBe("intent");
    expect(reason(() => checkEthereumPurchaseIntent(intent(VENUES.legacy, { clock: { chain: seconds(NOW), device: NOW } }), CHAIN_ID, NOW))).toBe("intent");
  });
});

describe("checkSendIntent", () => {
  const i = intent(VENUES.trade);
  const none = new Set<SendStep>();
  const approved = new Set<SendStep>(["approve"]);

  describe("when each step is exactly its one call, in order", () => {
    it("should answer the approve first", () => {
      expect(checkSendIntent(i, request(i, "approve"), none, CHAIN_ID, NOW)).toBe("approve");
    });

    it("should answer the purchase after the approve", () => {
      expect(checkSendIntent(i, request(i, "buy"), approved, CHAIN_ID, NOW)).toBe("buy");
    });

    it("should encode the approve as the venue's amount to the venue", () => {
      expect(approveCallData(i)).toBe(encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [TRADES as Hex, PRICE] }));
    });
  });

  describe("when a step comes out of order or twice", () => {
    it("should refuse the purchase before the approve", () => {
      expect(reason(() => checkSendIntent(i, request(i, "buy"), none, CHAIN_ID, NOW))).toBe("step");
    });

    it("should refuse the approve a second time", () => {
      expect(reason(() => checkSendIntent(i, request(i, "approve"), approved, CHAIN_ID, NOW))).toBe("step");
    });

    it("should refuse the purchase a second time", () => {
      expect(reason(() => checkSendIntent(i, request(i, "buy"), new Set<SendStep>(["approve", "buy"]), CHAIN_ID, NOW))).toBe("step");
    });
  });

  describe("when a field differs from the step's", () => {
    it.each<[string, Partial<SendRequest>, MismatchReason]>([
      ["another chain", { chainId: CHAIN.SEPOLIA }, "chain"],
      ["another sender", { from: OTHER }, "from"],
      ["value", { value: 1n }, "value"],
      ["another contract", { to: OTHER }, "to"],
      ["a byte more of calldata", { data: `${venueCallData(i)}00` as Hex }, "call"],
      ["another trade's calldata", { data: venueCallData(intent(VENUES.trade, { venue: { ...VENUES.trade, trade: trade({ signature: `0x${"22".repeat(65)}` }) } as EthereumVenue })) }, "call"],
      ["more gas than confirmed", { gas: 300_001n }, "fee"],
      ["a higher fee per gas", { maxFeePerGas: 40_000_000_001n }, "fee"],
      ["a higher tip", { maxPriorityFeePerGas: 1_000_000_001n }, "fee"],
    ])("should refuse %s", (_, overrides, expected) => {
      expect(reason(() => checkSendIntent(i, request(i, "buy", overrides), approved, CHAIN_ID, NOW))).toBe(expected);
    });
  });

  describe("when the intent takes no approve", () => {
    const direct = intent(VENUES.name, { approve: null, fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: null, buy: 300_000n } } });

    it("should answer the registration at once", () => {
      expect(checkSendIntent(direct, request(direct, "buy"), none, CHAIN_ID, NOW)).toBe("buy");
    });

    it("should refuse an approve of MANA", () => {
      expect(reason(() => checkSendIntent(direct, request(i, "approve"), none, CHAIN_ID, NOW))).toBe("to");
    });
  });
});

describe("an allowance that is set but short", () => {
  const base = intent(VENUES.legacy);
  const withReset = { ...base, approve: { ...base.approve!, reset: true } };
  const resetTx = (overrides: Partial<SendRequest> = {}): SendRequest => ({ ...request(withReset, "approve"), data: resetCallData(withReset)!, ...overrides });

  it("should take the reset, then the approve, then the purchase", () => {
    expect(stepsOf(withReset)).toEqual(["reset", "approve", "buy"]);
    expect(checkSendIntent(withReset, resetTx(), new Set(), CHAIN_ID, NOW)).toBe("reset");
    expect(checkSendIntent(withReset, request(withReset, "approve"), new Set<SendStep>(["reset"]), CHAIN_ID, NOW)).toBe("approve");
    expect(checkSendIntent(withReset, request(withReset, "buy"), new Set<SendStep>(["reset", "approve"]), CHAIN_ID, NOW)).toBe("buy");
  });

  it("should reset to zero, to the venue, and nothing else", () => {
    expect(resetCallData(withReset)).toBe(encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [LEGACY as Hex, 0n] }));
  });

  it("should refuse the approve before the reset", () => {
    expect(reason(() => checkSendIntent(withReset, request(withReset, "approve"), new Set(), CHAIN_ID, NOW))).toBe("call");
  });

  it("should refuse a second reset", () => {
    expect(reason(() => checkSendIntent(withReset, resetTx(), new Set<SendStep>(["reset"]), CHAIN_ID, NOW))).toBe("call");
  });

  it("should refuse the purchase before the approve that follows the reset", () => {
    expect(reason(() => checkSendIntent(withReset, request(withReset, "buy"), new Set<SendStep>(["reset"]), CHAIN_ID, NOW))).toBe("step");
  });

  it("should refuse a reset the intent doesn't take", () => {
    expect(reason(() => checkSendIntent(base, resetTx(), new Set(), CHAIN_ID, NOW))).toBe("call");
  });

  it("should refuse a reset with more gas than the approve's", () => {
    expect(reason(() => checkSendIntent(withReset, resetTx({ gas: 60_001n }), new Set(), CHAIN_ID, NOW))).toBe("fee");
  });

  it("should refuse an approve whose reset is not a yes or no", () => {
    expect(reason(() => checkEthereumPurchaseIntent({ ...base, approve: { ...base.approve!, reset: "yes" as never } }, CHAIN_ID, NOW))).toBe("approve");
  });
});

describe("the approval offers share", () => {
  const LATEST = latestOffChainMarketplace(CHAIN_ID).address.toLowerCase();
  const offer = (over: Partial<Extract<EthereumVenue, { kind: "offer" }>> = {}, intentOver: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent => {
    const venue = { kind: "offer" as const, marketplace: LATEST, open: 2n * PRICE, price: PRICE, ...over };
    return intent(venue, {
      approve: { token: MANA, spender: venue.marketplace, amount: venue.open + venue.price, reset: false },
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 0n } },
      ...intentOver,
    });
  };
  const check = (i: EthereumPurchaseIntent) => reason(() => checkEthereumPurchaseIntent(i, CHAIN_ID, NOW));

  it("should approve the open offers and the new one, and take no step after it", () => {
    const i = offer();
    expect(check(i)).toBe("passed");
    expect(stepsOf(i)).toEqual(["approve"]);
    expect(approveCallData(i)).toBe(encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [LATEST as Hex, 3n * PRICE] }));
    expect(checkSendIntent(i, request(i, "approve"), new Set(), CHAIN_ID, NOW)).toBe("approve");
  });

  it("should approve the open ones alone when there is no new one", () => {
    expect(check(offer({ price: 0n }))).toBe("passed");
  });

  it("should reset first when an allowance is set", () => {
    const i = offer();
    const withReset = { ...i, approve: { ...i.approve!, reset: true } };
    expect(stepsOf(withReset)).toEqual(["reset", "approve"]);
    expect(checkSendIntent(withReset, { ...request(withReset, "approve"), data: resetCallData(withReset)! }, new Set(), CHAIN_ID, NOW)).toBe("reset");
  });

  it.each<[string, string]>([
    ["an accept", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[trade()]] } as never)],
    ["a cancel", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[trade()]] } as never)],
    ["no call", "0x00000000"],
  ])("should never reach the marketplace, with %s", (_, data) => {
    const i = offer();
    for (const spent of [new Set<SendStep>(), new Set<SendStep>(["approve"])]) {
      expect(reason(() => checkSendIntent(i, { ...request(i, "approve"), to: LATEST, data: data as Hex, gas: 1n }, spent, CHAIN_ID, NOW))).toBe("to");
    }
    expect(reason(() => venueCallData(i))).toBe("step");
  });

  it.each<[string, EthereumPurchaseIntent, MismatchReason]>([
    ["an older marketplace", offer({ marketplace: deployedOffChainMarketplaces(CHAIN_ID)[1]!.address.toLowerCase() }), "venue"],
    ["the legacy marketplace", offer({ marketplace: LEGACY }), "venue"],
    ["another amount than the sum", offer({}, { approve: { token: MANA, spender: LATEST, amount: 3n * PRICE + 1n, reset: false } }), "approve"],
    ["nothing to cover", offer({ open: 0n, price: 0n }), "intent"],
    ["a price below zero, under the open ones", offer({ price: -1n }), "intent"],
    ["open offers below zero", offer({ open: -1n }), "intent"],
    ["more than the ceiling", offer({ open: OFFERS_CEILING }), "intent"],
    ["no approve", offer({}, { approve: null, fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: null, buy: 0n } } }), "approve"],
    ["gas for a call it doesn't make", offer({}, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: 60_000n, buy: 1n } } }), "fee"],
  ])("should refuse %s", (_, i, expected) => {
    expect(check(i)).toBe(expected);
  });

  it("should take the ceiling itself", () => {
    expect(check(offer({ open: OFFERS_CEILING - PRICE }))).toBe("passed");
  });
});

describe("an offer's cancel", () => {
  const signed = (over: Partial<OnChainTrade> = {}): OnChainTrade =>
    trade({
      signer: ACCOUNT as Hex,
      sent: [{ assetType: 1n, contractAddress: MANA as Hex, value: PRICE, beneficiary: ACCOUNT as Hex, extra: "0x" }],
      received: [{ assetType: 3n, contractAddress: LAND as Hex, value: 7n, beneficiary: ACCOUNT as Hex, extra: "0x" }],
      ...over,
    });
  const cancel = (over: Partial<Extract<EthereumVenue, { kind: "cancel" }>> = {}, intentOver: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent =>
    intent(
      { kind: "cancel", marketplace: TRADES, trade: signed(), ...over },
      { approve: null, fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: null, buy: 90_000n } }, ...intentOver },
    );
  const check = (i: EthereumPurchaseIntent) => reason(() => checkEthereumPurchaseIntent(i, CHAIN_ID, NOW));

  it("should be one call, to the marketplace it was signed for, with that trade alone", () => {
    for (const { address } of deployedOffChainMarketplaces(CHAIN_ID)) {
      const i = cancel({ marketplace: address.toLowerCase() });
      expect(check(i)).toBe("passed");
      expect(stepsOf(i)).toEqual(["buy"]);
      expect(venueCallData(i)).toBe(encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[signed()]] } as never));
      expect(checkSendIntent(i, request(i, "buy"), new Set(), CHAIN_ID, NOW)).toBe("buy");
    }
  });

  it.each<[string, unknown]>([
    ["accepts it", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[signed()]] } as never)],
    ["cancels two", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[signed(), signed({ signature: "0x2222" })]] } as never)],
    ["cancels another", encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[signed({ signature: "0x2222" })]] } as never)],
  ])("should refuse a call that %s", (_, data) => {
    const i = cancel();
    expect(reason(() => checkSendIntent(i, request(i, "buy", { data: data as Hex }), new Set(), CHAIN_ID, NOW))).toBe("call");
  });

  it("should cancel one on a used NAME, though none is made from here now", () => {
    const onName = signed({ received: [{ ...signed().received[0]!, contractAddress: landNetwork(CHAIN_ID).nameRegistrar as Hex }] });
    expect(check(cancel({ trade: onName }))).toBe("passed");
  });

  it.each([["MANA's", MANA], ["another", OTHER]])("should cancel one priced in USD as it was signed, at %s address", (_, address) => {
    const priced = signed({ sent: [{ ...signed().sent[0]!, assetType: 2n, contractAddress: address as Hex }] });
    const i = cancel({ trade: priced });
    expect(check(i)).toBe("passed");
    expect(venueCallData(i)).toBe(encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[priced]] } as never));
  });

  it("should take one that ran out: cancelling it does no harm", () => {
    expect(check(cancel({ trade: signed({ checks: { ...trade().checks, expiration: 1n } }) }))).toBe("passed");
  });

  it.each<[string, EthereumPurchaseIntent, MismatchReason]>([
    ["another contract", cancel({ marketplace: OTHER }), "venue"],
    ["the legacy marketplace", cancel({ marketplace: LEGACY }), "venue"],
    ["someone else's offer", cancel({ trade: signed({ signer: SELLER }) }), "from"],
    ["one with no signature", cancel({ trade: signed({ signature: "0x" }) }), "message"],
    ["a listing of the account's", cancel({ trade: trade({ signer: ACCOUNT as Hex }) }), "sent"],
    ["one that gives another token", cancel({ trade: signed({ sent: [{ ...signed().sent[0]!, contractAddress: OTHER }] }) }), "sent"],
    ["one priced in USD that takes MANA, a listing's shape", cancel({ trade: signed({ sent: [{ ...signed().sent[0]!, assetType: 2n }], received: [{ ...signed().received[0]!, assetType: 1n, contractAddress: MANA as Hex }] }) }), "received"],
    ["one that gives a token", cancel({ trade: signed({ sent: [{ ...signed().sent[0]!, assetType: 3n }] }) }), "sent"],
    ["one that gives two things", cancel({ trade: signed({ sent: [signed().sent[0]!, signed().sent[0]!] }) }), "sent"],
    ["one that takes nothing", cancel({ trade: signed({ received: [] }) }), "received"],
    ["one that takes no token", cancel({ trade: signed({ received: [{ ...signed().received[0]!, assetType: 4n }] }) }), "received"],
    ["an approve", cancel({}, { approve: { token: MANA, spender: TRADES, amount: 0n, reset: false }, fee: { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gas: { approve: 1n, buy: 1n } } }), "approve"],
    ["no gas for its call", cancel({}, { fee: { maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gas: { approve: null, buy: 0n } } }), "fee"],
  ])("should refuse %s", (_, i, expected) => {
    expect(check(i)).toBe(expected);
  });
});

describe("readSendRequest", () => {
  const i = intent(VENUES.legacy);
  const params = sendRequestParams(request(i, "approve"));

  it("should read back what sendRequestParams writes", () => {
    expect(readSendRequest(params)).toEqual(request(i, "approve"));
  });

  it("should refuse a field outside the step's", () => {
    expect(reason(() => readSendRequest({ ...params, nonce: "0x1" }))).toBe("fields");
  });

  it("should refuse a missing field", () => {
    const { gas: _gas, ...missing } = params;
    expect(reason(() => readSendRequest(missing))).toBe("fields");
  });

  it("should refuse a quantity that is not hex", () => {
    expect(reason(() => readSendRequest({ ...params, gas: "60000" }))).toBe("fields");
  });
});

describe("a transfer", () => {
  const NET = landNetwork(CHAIN_ID);
  const WEARABLE = "0x32b7495895264ac9d0b12d32afd435453458b1c6";
  const TO = `0x${"d4".repeat(20)}`;
  type Transfer = Extract<EthereumVenue, { kind: "transfer" }>;
  const transfer = (over: Partial<Transfer> = {}, intentOver: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent =>
    intent(
      { kind: "transfer", contract: LAND, tokenId: 7n, to: TO, fingerprint: null, record: false, ...over },
      { approve: null, fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: null, buy: 180_000n } }, ...intentOver },
    );
  const check = (i: EthereumPurchaseIntent, chainId: 1 | 11155111 = CHAIN_ID) => reason(() => checkEthereumPurchaseIntent(i, chainId, NOW));
  const gas = (buy: bigint, tip = 1n) => ({ fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: tip, gas: { approve: null, buy } } });

  it.each<[string, Partial<Transfer>]>([
    ["LAND", {}],
    ["an Estate with its fingerprint", { contract: ESTATE, fingerprint: FINGERPRINT }],
    ["a wearable", { contract: WEARABLE }],
    ["the last token id there can be", { tokenId: 2n ** 256n - 1n }],
    ["the first address that isn't low", { to: "0x0000000000000000000000000000000000010000" }],
  ])("should give %s away with the token's own safe call alone", (_, over) => {
    const i = transfer(over);
    const { contract, tokenId, to } = i.venue as Transfer;
    expect(check(i)).toBe("passed");
    expect(stepsOf(i)).toEqual(["buy"]);
    expect(venueContract(i)).toBe(contract);
    expect(venueCallData(i)).toBe(encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [ACCOUNT as Hex, to as Hex, tokenId] }));
    expect(checkSendIntent(i, request(i, "buy"), new Set(), CHAIN_ID, NOW)).toBe("buy");
  });

  it.each<[string, Hex]>([
    ["the plain transfer", encodeFunctionData({ abi: ERC721_ABI, functionName: "transferFrom", args: [ACCOUNT as Hex, TO as Hex, 7n] })],
    ["another recipient", encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [ACCOUNT as Hex, OTHER, 7n] })],
    ["another token", encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [ACCOUNT as Hex, TO as Hex, 8n] })],
    ["another sender", encodeFunctionData({ abi: ERC721_ABI, functionName: "safeTransferFrom", args: [OTHER, TO as Hex, 7n] })],
    ["data beside it", encodeFunctionData({ abi: LEGACY_ACCEPT_BID_ABI, functionName: "safeTransferFrom", args: [ACCOUNT as Hex, TO as Hex, 7n, "0x"] })],
    ["an approval of everything", encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [TO as Hex, true] })],
  ])("should refuse a call with %s", (_, data) => {
    const i = transfer();
    expect(reason(() => checkSendIntent(i, { ...request(i, "buy"), data }, new Set(), CHAIN_ID, NOW))).toBe("call");
  });

  it("should refuse the same call to another contract, with ETH, or twice", () => {
    const i = transfer();
    expect(reason(() => checkSendIntent(i, request(i, "buy", { to: WEARABLE }), new Set(), CHAIN_ID, NOW))).toBe("to");
    expect(reason(() => checkSendIntent(i, request(i, "buy", { value: 1n }), new Set(), CHAIN_ID, NOW))).toBe("value");
    expect(reason(() => checkSendIntent(i, request(i, "buy"), new Set<SendStep>(["buy"]), CHAIN_ID, NOW))).not.toBe("passed");
  });

  it.each<[string, string]>([
    ["MANA", MANA],
    ["the NAMEs' controller", CONTROLLER],
    ["a marketplace", TRADES],
    ["Rentals", NET.rentals],
    ["a contract nobody listed", OTHER],
    ["the account", ACCOUNT],
    ["no address", "0x1234"],
  ])("should refuse to give a token of %s", (_, contract) => {
    expect(check(transfer({ contract }))).toBe("contract");
  });

  it("should take no wearable on Sepolia, where none was tried", () => {
    const sepolia = landNetwork(CHAIN.SEPOLIA);
    const there = (contract: string) => check({ ...transfer({ contract }), chainId: CHAIN.SEPOLIA }, CHAIN.SEPOLIA);
    expect(there(sepolia.land.toLowerCase())).toBe("passed");
    expect(there(WEARABLE)).toBe("contract");
    expect(there(LAND)).toBe("contract");
  });

  it.each<[string, string]>([
    ["nobody", `0x${"0".repeat(40)}`],
    ["0x…01", `0x${"0".repeat(39)}1`],
    ["0x…dEaD", `0x${"0".repeat(36)}dead`],
    ["the last of the low ones", `0x${"0".repeat(36)}ffff`],
    ["0xdead…", `0xdead${"0".repeat(36)}`],
    ["the account", ACCOUNT],
    ["the token's own contract", LAND],
    ["the Estates", ESTATE],
    ["a wearable's contract", WEARABLE],
    ["the NAMEs", NET.nameRegistrar.toLowerCase()],
    ["the NAMEs' controller", CONTROLLER],
    ["MANA", MANA],
    ["Rentals", NET.rentals.toLowerCase()],
    ["the legacy marketplace", LEGACY],
    ["the legacy bids", LEGACY_BID[CHAIN_ID]!.address.toLowerCase()],
    ...deployedOffChainMarketplaces(CHAIN_ID).map((m): [string, string] => [`the marketplace ${m.address}`, m.address.toLowerCase()]),
    ["MANA on Polygon", manaToken(CHAIN.POLYGON).address.toLowerCase()],
    ["a marketplace on Polygon", deployedOffChainMarketplaces(CHAIN.POLYGON)[0]!.address.toLowerCase()],
    ["the old bids on Polygon", LEGACY_BID[CHAIN.POLYGON]!.address.toLowerCase()],
    ["the Credits contract on Polygon", "0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5"],
    ["the Store on Polygon", "0x214ffc0f0103735728dc66b61a22e4f163e275ae"],
    ["a coupon manager on Polygon", "0x655fdfa91d69ea49f4ce1a8f7f7e2622c8630813"],
    ["LAND on Sepolia", landNetwork(CHAIN.SEPOLIA).land.toLowerCase()],
    ["MANA on Amoy", manaToken(CHAIN.AMOY).address.toLowerCase()],
    ["an address with capitals", TO.toUpperCase().replace("0X", "0x")],
    ["no address", "0xd4"],
  ])("should refuse to give it to %s", (_, to) => {
    expect(check(transfer({ to }))).toBe("to");
  });

  it("should tell the contracts it refuses, whatever their capitals, from an account", () => {
    for (const to of [LAND, WEARABLE, MANA, manaToken(CHAIN.POLYGON).address, deployedOffChainMarketplaces(CHAIN.POLYGON)[0]!.address, LAND.toUpperCase().replace("0X", "0x"), MANA.toUpperCase().replace("0X", "0x")]) expect(isRefusedContract(to)).toBe(true);
    expect(isRefusedContract(TO)).toBe(false);
  });

  it.each<[string, EthereumPurchaseIntent, MismatchReason]>([
    ["an Estate without its fingerprint", transfer({ contract: ESTATE }), "intent"],
    ["an Estate with half a fingerprint", transfer({ contract: ESTATE, fingerprint: "0xf0" }), "intent"],
    ["LAND with a fingerprint", transfer({ fingerprint: FINGERPRINT }), "intent"],
    ["a token id below zero", transfer({ tokenId: -1n }), "intent"],
    ["a token id past uint256", transfer({ tokenId: 2n ** 256n }), "intent"],
    ["an approve", transfer({}, { approve: { token: MANA, spender: LAND, amount: 1n, reset: false }, fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, gas: { approve: 60_000n, buy: 1n } } }), "approve"],
    ["more gas than its ceiling", transfer({}, gas(TRANSFER_GAS_LIMIT.amsterdam + 1n)), "fee"],
    ["a tip past its ceiling", transfer({}, gas(180_000n, MAX_TRANSFER_PRIORITY_FEE_PER_GAS + 1n)), "fee"],
  ])("should refuse %s", (_, i, expected) => {
    expect(check(i)).toBe(expected);
  });

  it("should take its two ceilings themselves, and leave the others' tip where it was", () => {
    expect(check(transfer({}, gas(TRANSFER_GAS_LIMIT.amsterdam, MAX_TRANSFER_PRIORITY_FEE_PER_GAS)))).toBe("passed");
    expect(check(intent(VENUES.legacy, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 3_000_000_001n, gas: { approve: 60_000n, buy: 300_000n } } }))).toBe("fee");
  });

  describe("of a NAME", () => {
    const REGISTRAR = NET.nameRegistrar.toLowerCase();
    const name = (over: Partial<Transfer> = {}, intentOver: Partial<EthereumPurchaseIntent> = {}) =>
      transfer({ contract: REGISTRAR, record: true, ...over }, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: 60_000n, buy: 180_000n } }, ...intentOver });
    const reclaim = (to: string, tokenId = 7n) => encodeFunctionData({ abi: registrarAbi, functionName: "reclaim", args: [tokenId, to as Hex] });
    const record = (i: EthereumPurchaseIntent, over: Partial<SendRequest> = {}) => ({ ...request(i, "buy"), data: reclaim(TO), gas: 60_000n, ...over });
    const step = (i: EthereumPurchaseIntent, tx: SendRequest, spent: SendStep[] = []) => {
      try {
        return checkSendIntent(i, tx, new Set(spent), CHAIN_ID, NOW);
      } catch (e) {
        return (e as IntentMismatchError).reason;
      }
    };

    it("should hand its record to the recipient, then give the NAME, in that order and once each", () => {
      const i = name();
      expect(check(i)).toBe("passed");
      expect(stepsOf(i)).toEqual(["approve", "buy"]);
      expect(step(i, record(i))).toBe("approve");
      expect(step(i, request(i, "buy"), ["approve"])).toBe("buy");
      // The NAME before its record, or either twice.
      expect(step(i, request(i, "buy"))).toBe("call");
      expect(step(i, record(i), ["approve"])).toBe("call");
      expect(step(i, request(i, "buy"), ["approve", "buy"])).toBe("step");
    });

    it("should give it in one step once the record is theirs", () => {
      const i = name({ record: false }, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1n, gas: { approve: null, buy: 180_000n } } });
      expect(check(i)).toBe("passed");
      expect(stepsOf(i)).toEqual(["buy"]);
      expect(step(i, request(i, "buy"))).toBe("buy");
      expect(step(i, record(i))).toBe("call");
    });

    it.each<[string, Partial<SendRequest>, MismatchReason]>([
      ["to somebody else", { data: reclaim(OTHER) }, "call"],
      ["to the account", { data: reclaim(ACCOUNT) }, "call"],
      ["of another NAME", { data: reclaim(TO, 8n) }, "call"],
      ["with more gas than confirmed", { gas: 60_001n }, "fee"],
      ["at another contract", { to: CONTROLLER }, "to"],
    ])("should refuse to hand over a record %s", (_, over, expected) => {
      const i = name();
      expect(step(i, record(i, over))).toBe(expected);
    });

    it.each<[string, EthereumPurchaseIntent, MismatchReason]>([
      ["a record of LAND", name({ contract: LAND }), "intent"],
      ["a record that is neither given nor not", name({ record: undefined as never }), "intent"],
      ["a record with no gas confirmed for it", name({}, { fee: { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, gas: { approve: null, buy: 1n } } }), "fee"],
      ["gas for a record it doesn't give", name({ record: false }), "fee"],
    ])("should refuse %s", (_, i, expected) => {
      expect(check(i)).toBe(expected);
    });
  });
});

it("should let only what takes a token out offer the higher tip", () => {
  const action = (name: string) => maxPriorityFee({ kind: "action", action: { name } } as never);
  expect([maxPriorityFee({ kind: "transfer" } as never), maxPriorityFee({ kind: "rent" } as never), action("acceptOffer")]).toEqual(Array(3).fill(MAX_TRANSFER_PRIORITY_FEE_PER_GAS));
  expect([maxPriorityFee({ kind: "trade" } as never), action("allowSales"), action("unlist")]).toEqual(Array(3).fill(MAX_PRIORITY_FEE_PER_GAS));
});

describe("a rent", () => {
  const NET = landNetwork(CHAIN_ID);
  const RENTALS = NET.rentals.toLowerCase();
  const LESSOR = `0x${"1e".repeat(20)}` as Hex;
  const PER_DAY = 10n ** 18n;
  const ZERO_WORD = `0x${"00".repeat(32)}` as Hex;
  const SECONDS = BigInt(NOW / 1000);
  type Rent = Extract<EthereumVenue, { kind: "rent" }>;
  const listing = (over: Partial<OnChainListing> = {}): OnChainListing => ({
    signer: LESSOR,
    contractAddress: LAND as Hex,
    tokenId: 7n,
    expiration: SECONDS + 86_400n,
    indexes: [0n, 0n, 0n],
    pricePerDay: [PER_DAY, 2n * PER_DAY],
    maxDays: [7n, 30n],
    minDays: [7n, 10n],
    target: "0x0000000000000000000000000000000000000000",
    signature: `0x${"ab".repeat(65)}`,
    ...over,
  });
  const venue = (over: Partial<Rent> = {}, list: Partial<OnChainListing> = {}): Rent => ({
    kind: "rent",
    rentals: RENTALS,
    listing: listing(list),
    operator: ACCOUNT,
    index: 0n,
    days: 7n,
    price: 7n * PER_DAY,
    fingerprint: ZERO_WORD,
    parcels: 0n,
    ...over,
  });
  const rent = (over: Partial<Rent> = {}, list: Partial<OnChainListing> = {}, intentOver: Partial<EthereumPurchaseIntent> = {}): EthereumPurchaseIntent => {
    const v = venue(over, list);
    return intent(v, {
      approve: { token: MANA, spender: RENTALS, amount: v.price, reset: false },
      fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: 450_000n } },
      clock: { chain: SECONDS, device: NOW },
      ...intentOver,
    });
  };
  const check = (i: EthereumPurchaseIntent) => reason(() => checkEthereumPurchaseIntent(i, CHAIN_ID, NOW));

  it.each<[string, Partial<Rent>, Partial<OnChainListing>]>([
    ["LAND for the first period's days", {}, {}],
    ["LAND for some days of a longer period", { index: 1n, days: 12n, price: 24n * PER_DAY }, {}],
    ["an Estate with its fingerprint and size", { fingerprint: FINGERPRINT, parcels: 100n }, { contractAddress: ESTATE as Hex }],
    ["a listing made for this account", {}, { target: ACCOUNT as Hex }],
    ["with another operator", { operator: OTHER.toLowerCase() }, {}],
  ])("should rent %s with MANA's approve of the days' price, then the listing's accept", (_, over, list) => {
    const i = rent(over, list);
    const v = i.venue as Rent;
    expect(check(i)).toBe("passed");
    expect(stepsOf(i)).toEqual(["approve", "buy"]);
    expect(venueContract(i)).toBe(RENTALS);
    expect(venueCallData(i)).toBe(encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [v.listing, v.operator as Hex, v.index, v.days, v.fingerprint] }));
    expect(checkSendIntent(i, request(i, "approve"), new Set(), CHAIN_ID, NOW)).toBe("approve");
    expect(checkSendIntent(i, request(i, "buy"), new Set(["approve"]), CHAIN_ID, NOW)).toBe("buy");
  });

  it.each<[string, Partial<Rent>, Partial<OnChainListing>, Partial<EthereumPurchaseIntent>, MismatchReason]>([
    ["another Rentals contract", { rentals: OTHER.toLowerCase() }, {}, {}, "venue"],
    ["a token that isn't LAND's", {}, { contractAddress: OTHER }, {}, "contract"],
    ["the account's own listing", {}, { signer: ACCOUNT as Hex }, {}, "from"],
    ["a listing made for somebody else", {}, { target: OTHER }, {}, "intent"],
    ["a period the listing hasn't", { index: 2n }, {}, {}, "intent"],
    ["fewer days than the period's", { days: 6n, price: 6n * PER_DAY }, {}, {}, "intent"],
    ["more days than the period's", { days: 8n, price: 8n * PER_DAY }, {}, {}, "intent"],
    ["periods of different lengths", {}, { maxDays: [7n] }, {}, "intent"],
    ["more than 16 periods", {}, { pricePerDay: Array(17).fill(PER_DAY), maxDays: Array(17).fill(7n), minDays: Array(17).fill(7n) }, {}, "intent"],
    ["a price that isn't the days' MANA", { price: 6n * PER_DAY }, {}, {}, "approve"],
    ["an expiry in milliseconds", {}, { expiration: BigInt(NOW) + 86_400_000n }, {}, "intent"],
    ["an expired listing", {}, { expiration: SECONDS }, {}, "intent"],
    ["no clock to hold its expiry to", {}, {}, { clock: null }, "intent"],
    ["no signature", {}, { signature: "0x" }, {}, "message"],
    ["a burn address as operator", { operator: "0x000000000000000000000000000000000000dead" }, {}, {}, "to"],
    ["the zero address as operator", { operator: "0x0000000000000000000000000000000000000000" }, {}, {}, "to"],
    ["an operator in capitals", { operator: OTHER.toUpperCase().replace("0X", "0x") }, {}, {}, "to"],
    ["the Rentals contract as operator", { operator: RENTALS }, {}, {}, "to"],
    ["the LAND registry as operator", { operator: NET.land.toLowerCase() }, {}, {}, "to"],
    ["a marketplace as operator", { operator: latestOffChainMarketplace(CHAIN_ID).address.toLowerCase() }, {}, {}, "to"],
    ["a wearable's contract as operator", { operator: "0x32b7495895264ac9d0b12d32afd435453458b1c6" }, {}, {}, "to"],
    ["LAND with a fingerprint", { fingerprint: FINGERPRINT }, {}, {}, "intent"],
    ["an Estate without its fingerprint", { parcels: 2n }, { contractAddress: ESTATE as Hex }, {}, "intent"],
    ["an Estate without its size", { fingerprint: FINGERPRINT }, { contractAddress: ESTATE as Hex }, {}, "intent"],
  ])("should refuse %s", (_, over, list, intentOver, why) => {
    expect(check(rent(over, list, intentOver))).toBe(why);
  });

  it("should name as operator the account or an address a token may be given to, written in small letters", () => {
    expect([isOperator(ACCOUNT, ACCOUNT), isOperator(OTHER.toLowerCase(), ACCOUNT), isOperator(ACCOUNT, ACCOUNT.toUpperCase().replace("0X", "0x"))]).toEqual([true, true, true]);
    expect([isOperator(OTHER.toUpperCase().replace("0X", "0x"), ACCOUNT), isOperator("0x000000000000000000000000000000000000dead", ACCOUNT), isOperator(RENTALS, ACCOUNT), isOperator("not an address", ACCOUNT)]).toEqual([false, false, false, false]);
  });

  it("should refuse an approve that isn't the days' MANA", () => {
    const i = rent();
    expect(check({ ...i, approve: { ...i.approve!, amount: 8n * PER_DAY } })).toBe("approve");
  });

  it("should take as much gas as the network may need for an Estate's parcels, and no more", () => {
    const estate = (buy: bigint) =>
      rent({ fingerprint: FINGERPRINT, parcels: 2_000n }, { contractAddress: ESTATE as Hex }, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy } } });
    expect(check(estate(rentGasLimit(2_000n, "amsterdam")))).toBe("passed");
    expect(check(estate(rentGasLimit(2_000n, "amsterdam") + 1n))).toBe("fee");
    expect(check(rent({}, {}, { fee: { maxFeePerGas: 40_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: { approve: 60_000n, buy: rentGasLimit(0n, "amsterdam") + 1n } } }))).toBe("fee");
  });

  it.each<[string, (v: Rent) => Hex]>([
    ["another operator", (v) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [v.listing, OTHER, v.index, v.days, v.fingerprint] })],
    ["another period", (v) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [v.listing, v.operator as Hex, 1n, v.days, v.fingerprint] })],
    ["more days", (v) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [v.listing, v.operator as Hex, v.index, 30n, v.fingerprint] })],
    ["another listing", (v) => encodeFunctionData({ abi: RENTALS_ABI, functionName: "acceptListing", args: [{ ...v.listing, tokenId: 8n }, v.operator as Hex, v.index, v.days, v.fingerprint] })],
  ])("should refuse a call with %s", (_, data) => {
    const i = rent();
    expect(reason(() => checkSendIntent(i, { ...request(i, "buy"), data: data(i.venue as Rent) }, new Set(["approve"]), CHAIN_ID, NOW))).toBe("call");
  });
});
