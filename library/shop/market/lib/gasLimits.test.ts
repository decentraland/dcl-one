import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { landNetwork } from "../../land/contracts";
import { APPROVE_GAS_LIMIT, buyGasLimit, CANCEL_GAS_LIMIT, estateIn, nameGasLimit, RECORD_GAS_LIMIT, rentGasLimit, rentParcelsLimit, TRANSACTION_GAS_LIMIT, TRANSFER_GAS_LIMIT, type GasRules } from "./gasLimits";
import { ETHEREUM_ACTIONS } from "./ethereumActions";
import { gasLimitsOf, type EthereumVenue } from "./sendIntent";

const net = landNetwork(1);
const WEARABLE = `0x${"c3".repeat(20)}`;
const limitsOf = (venue: EthereumVenue, rules: GasRules, parcels: bigint | null = null) => gasLimitsOf(venue, rules, parcels);
const legacy = (nft: string, fingerprint: Hex | null = null): EthereumVenue => ({ kind: "legacy", marketplace: WEARABLE, nft, tokenId: 7n, price: 1n, fingerprint });

/** The most each call was estimated to take on mainnet's contracts: Osaka's rules, then Amsterdam's on a fork. */
const ESTIMATED: [string, (rules: GasRules) => bigint, bigint, bigint][] = [
  ["MANA's approve", (r) => APPROVE_GAS_LIMIT[r], 46_831n, 129_561n],
  ["an approve for a sale", (r) => ETHEREUM_ACTIONS.allowSales.gasLimit[r], 63_247n, 147_343n],
  ["an approve for a rental", (r) => ETHEREUM_ACTIONS.allowRentals.gasLimit[r], 63_247n, 147_343n],
  ["a listing taken down", (r) => ETHEREUM_ACTIONS.unlist.gasLimit[r], 59_579n, 142_499n],
  ["an offer cancelled", (r) => CANCEL_GAS_LIMIT[r], 59_579n, 142_499n],
  ["an older listing taken down", (r) => ETHEREUM_ACTIONS.removeOrder.gasLimit[r], 61_001n, 99_258n],
  ["a rental listing taken down", (r) => ETHEREUM_ACTIONS.withdrawRental.gasLimit[r], 54_792n, 141_323n],
  ["an Estate taken back", (r) => ETHEREUM_ACTIONS.takeBack.gasLimit[r], 189_620n, 564_003n],
  ["the largest offer accepted", (r) => ETHEREUM_ACTIONS.acceptOffer.gasLimit[r], 4_866_229n, 7_264_233n],
  ["a NAME's record", (r) => RECORD_GAS_LIMIT[r], 45_708n, 50_088n],
  ["an Estate given to a Safe", (r) => TRANSFER_GAS_LIMIT[r], 171_853n, 464_570n],
  ["a NAME registered", nameGasLimit, 301_702n, 1_056_162n],
  ["a wearable's older order", (r) => buyGasLimit("legacy", null, r), 230_766n, 628_262n],
  ["a LAND's listing", (r) => buyGasLimit("trade", null, r), 296_879n, 894_189n],
  // A plain listing's 894,201, and what the dearest of LAND takes over a plain one.
  ["a NAME's listing", (r) => buyGasLimit("trade", null, r), 303_000n, 985_742n],
  ["an older order for 100 parcels", (r) => buyGasLimit("legacy", 100n, r), 497_878n, 1_019_130n],
  ["an older order for 2,001 parcels", (r) => buyGasLimit("legacy", 2_001n, r), 4_864_659n, 7_174_201n],
  ["a listing for 100 parcels", (r) => buyGasLimit("trade", 100n, r), 538_190n, 1_255_989n],
  ["a listing for 2,001 parcels", (r) => buyGasLimit("trade", 2_001n, r), 4_866_229n, 7_264_233n],
  ["a LAND's rent", (r) => rentGasLimit(0n, r), 392_062n, 1_292_583n],
  ["a rent of 100 parcels", (r) => rentGasLimit(100n, r), 644_473n, 1_644_640n],
  ["a rent of 2,001 parcels", (r) => rentGasLimit(2_001n, r), 5_009_996n, 7_748_253n],
];

describe("the gas limits of an email account's Ethereum transactions", () => {
  it.each(ESTIMATED)("should leave %s at least 10%% over its estimate under Osaka's rules, and 25%% under Amsterdam's", (_, limit, osaka, amsterdam) => {
    expect(limit("osaka") * 100n).toBeGreaterThanOrEqual(osaka * 110n);
    expect(limit("amsterdam") * 100n).toBeGreaterThanOrEqual(amsterdam * 125n);
  });

  it.each(ESTIMATED)("should never let %s take more under Osaka's rules than under Amsterdam's", (_, limit) => {
    expect(limit("osaka")).toBeLessThanOrEqual(limit("amsterdam"));
  });

  it("should stop an Estate's purchase, however many parcels it has, where an accepted offer stops", () => {
    expect([buyGasLimit("trade", 9_559n, "osaka"), buyGasLimit("trade", 9_559n, "amsterdam")]).toEqual([6_000_000n, 9_100_000n]);
  });

  it("should give a rent of more parcels than one transaction can check no gas at all", () => {
    expect([rentParcelsLimit("osaka"), rentParcelsLimit("amsterdam")]).toEqual([6_490n, 3_760n]);
    for (const rules of ["osaka", "amsterdam"] as const) {
      const rent = { kind: "rent" } as Extract<EthereumVenue, { kind: "rent" }>;
      expect(rentGasLimit(rentParcelsLimit(rules), rules)).toBeLessThanOrEqual(TRANSACTION_GAS_LIMIT);
      expect(limitsOf(rent, rules, rentParcelsLimit(rules)).buy).toBe(rentGasLimit(rentParcelsLimit(rules), rules));
      expect(limitsOf(rent, rules, rentParcelsLimit(rules) + 1n).buy).toBe(0n);
    }
  });

  it("should know an Estate by its contract, whatever a page says of it", () => {
    expect(estateIn(legacy(net.estate), 1)).toEqual({ contract: net.estate, tokenId: 7n });
    expect(estateIn(legacy(net.estate.toUpperCase().replace("0X", "0x")), 1)).not.toBeNull();
    // A fingerprint is only an Estate's, and says nothing here.
    for (const nft of [net.land, net.nameRegistrar, WEARABLE]) expect(estateIn(legacy(nft, `0x${"ab".repeat(32)}`), 1)).toBeNull();
  });
});
