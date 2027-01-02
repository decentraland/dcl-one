import { creditSlotReads, creditsReads } from "./lib/stack-credits.mts";
import { settingsReads } from "./lib/stack-settings.mts";
import { toleranceReads, tradeReads } from "./lib/stack-trade-cache.mts";
import { readFileSync } from "node:fs";
import { concat, keccak256, pad, toFunctionSelector, toHex, zeroAddress } from "viem";
import { AMOY_COLLECTION_FACTORY, AMOY_COLLECTION_MANAGER, AMOY_MANA, SEPOLIA_MANA } from "./lib/contracts.mts";
import { anchors, hex, pins, type Network, type Read } from "./lib/stack-cache.mts";
import { beaconRoots, committee, word } from "./lib/stack-store.mts";

const history = "0x0000f90827f1c53a10cb7a02335b175320002935";
const withdrawals = "0x00000961ef480eb55e80d19ad83579a64c007002";
const consolidations = "0x0000bbddc7ce488642fb579f8b00f3a590007251";
const implementation = "0x6d6da988334cf86c422a45cd3ad67d6eda5d0073";
const implementationSlot = "0xbaab7dbf64751104133af04abc7d9979f0fda3b059a322a8333f533d3f32bf7f";

const range = (start: number | string, count: number) =>
  Array.from({ length: count }, (_, i) => toHex(BigInt(start) + BigInt(i)));

// MANA balance mapping for the public fee recipient at the Store's pinned slot 5.
const feeBalance = "0x64593ecff9ad11ece3f9bb762b79d760f1d00f200df2b6fad98277d0d849d2ca";

export function readsFor(net: Network, relay = false, purchase = false) {
  const block = hex(pins[net].block);
  const reads: Read[] = [block, ...Object.keys(anchors[net])].map(height =>
    ({ method: "eth_getBlockByNumber", params: [height, height === block] }));
  function account(address: string, ...slots: (number | string)[]) {
    const target = address.toLowerCase();
    for (const method of ["eth_getCode", "eth_getBalance", "eth_getTransactionCount"])
      reads.push({ method, params: [target, block] });
    for (const slot of slots)
      reads.push({ method: "eth_getStorageAt", params: [target, typeof slot === "number" ? hex(slot) : slot, block] });
  }
  account(zeroAddress);
  account(beaconRoots);
  // A fresh quote after buying estimates gas for the next block.
  const blocks = net === "amoy" ? (purchase ? 73 : relay ? 72 : 70) : 12;
  account(history, ...range(pins[net].block % 8191, blocks));
  for (const address of [withdrawals, consolidations]) account(address, ...range(0, net === "amoy" ? 0 : 4));
  if (net === "sepolia") {
    account(SEPOLIA_MANA);
  } else {
    const registry = new URL("../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
    const contracts = JSON.parse(readFileSync(registry, "utf8")).amoy;
    const array = (index: number) => keccak256(word(index));
    const common = keccak256(concat([keccak256(toHex("common")), word(4)]));
    const approve = pad(toFunctionSelector("setApproved(bool)"), { dir: "right", size: 32 });
    account(AMOY_COLLECTION_FACTORY, 0, 2, 4, ...range(array(2), 70), array(4));
    account(committee, 0);
    account("@committee-owner");
    account(contracts.Forwarder, 1);
    account(contracts.UpgradeableBeacon, 1);
    account(contracts.CollectionImplementation);
    account(contracts.RaritiesWithOracle, 3, 5, common, ...range(array(3), 3));
    account(contracts.ChainlinkOracle);
    account(contracts.DummyDataFeed, 0, 1, 2);
    account(AMOY_COLLECTION_MANAGER, 5, keccak256(concat([approve, word(8)])));
    account(AMOY_MANA, implementationSlot, ...(relay ? [9, feeBalance] : []));
    if (relay) {
      account(toHex(1, { size: 20 })); // ecrecover precompile
      account(contracts.CollectionStore, 1, 3, 4, 5);
      if (purchase) {
        // The sales index checks both venues' royalties cut at startup.
        account(contracts.MarketplaceV2, 8);
        account(contracts.ERC721Bid, 9);
      }
    }
    account(implementation);
  }
  return reads;
}

if (import.meta.main) {
  const net = process.argv[2];
  if (net !== "amoy" && net !== "sepolia") throw Error("Choose amoy or sepolia");
  const purchase = process.argv[3] === "--purchase";
  const slots = process.argv[3] === "--trade-pages" ? "pages" : process.argv[3] === "--trade-slots";
  const trades = slots || process.argv[3] === "--trades";
  const settings = process.argv[3] === "--settings";
  const credits = process.argv[3] === "--credits-code", creditSlots = process.argv[3] === "--credits-slots";
  const tolerance = process.argv[3] === "--trade-tolerance";
  if ((trades || credits || creditSlots || tolerance) && net !== "amoy") throw Error("Amoy only");
  if (settings && net !== "sepolia") throw Error("Sepolia only");
  console.log(JSON.stringify(settings ? settingsReads() : credits ? creditsReads() : creditSlots ? creditSlotReads() : tolerance ? toleranceReads() : trades ? tradeReads(slots) : readsFor(net, purchase || process.argv[3] === "--relay", purchase)));
}
