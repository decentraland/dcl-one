import { ethereumPermissions, otherSpenders } from "./stack-settings.mts";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { maxUint256, concat, decodeAbiParameters, parseAbiParameters, encodeFunctionData, getContractAddress, keccak256, parseAbi, toHex, type Hex, type Abi } from "viem";
import { AMOY_TRADE_CONTRACTS, SEPOLIA_MANA, AMOY_MANA, AMOY_COLLECTION_FACTORY as factory, AMOY_FORWARDER as forwarder, AMOY_COLLECTION_MANAGER as manager } from "./contracts.mts";
import { isOffer, isTrade, itemsOf, sellsItem, tradeCases, type TradeId } from "./stack-plan.mts";
import { hex, isPinnedHash, pins, type Network, type replay } from "./stack-cache.mts";

export type Rpc = (method: string, params: unknown[]) => Promise<unknown>;
export const word = (n: number | bigint) => toHex(n, { size: 32 });
const registry = new URL("../../../services/catalyst/shop/src/evm/addresses.json", import.meta.url);
export const { Committee: committee, CollectionStore: store, RaritiesWithOracle: rarities, RoyaltiesManager: royalties } =
  JSON.parse(readFileSync(registry, "utf8")).amoy as Record<string, Hex>;
// The Amoy factory proxy code hash in the Builder network registry.
const bytecodeHash = "0xe8aa6287567a0945907cc65108e8b18ba8cd8bff5675eb3b3d405125525ed1cf";
function call(declaration: string, ...args: unknown[]) {
  return encodeFunctionData({ abi: parseAbi(["function " + declaration]) as Abi, args });
}

// The second name has nothing that a search for the first one matches.
const names = ["Store 1", "Cap"];
/** The names by which a creator's case finds its collection and its item. */
export const creatorNames = { collection: "E2E Hats Kept", item: "Hat never on sale" };
/** `own`: the collection of a creator's case, under the names that the case looks for. */
export function item(creator: Hex, items: 1 | 2 = 1, own = false) {
  const salt = word(991);
  const init = call("initialize(string,string,string,address,bool,bool,address,(string,uint256,address,string)[])",
    own ? creatorNames.collection : "Local collection", "LOCAL", "http://127.0.0.1/contents/", creator, true, false, rarities,
    (own ? [creatorNames.item] : names.slice(0, items)).map(name => ["common", 10n ** 18n, creator, "1:w:" + name + ":Local:hat:BaseMale"]));
  const collection = getContractAddress({ opcode: "CREATE2", from: factory, bytecodeHash,
    salt: keccak256(concat([salt, forwarder, init])) }).toLowerCase() as Hex;
  return { salt, init, collection };
}

/**
 * `permitted`: setup also lets the marketplace move the seller's items and spend the buyer's MANA. `trades`: how many the case
 * stores. `cart`: nobody holds a copy yet, and setup lets the Store spend the buyer's MANA. `gives`: the seller starts with all three of
 * its permissions: the Store and the marketplace may spend its MANA, and the marketplace may move its items. `credits`: nobody holds a copy
 * yet, and the buyer has no MANA and gave no permission. `sells`: the seller is the collection's creator. Nobody holds a copy, has MANA
 * or gave a permission, and neither the Store nor the marketplace may sell the collection.
 */
export type Holders = { seller: Hex; buyer: Hex; permitted: boolean; trades?: 0 | 1 | 2; cart?: boolean; gives?: boolean; credits?: boolean; sells?: boolean };
/**
 * The blocks that setup mines after its first two, whatever a trade adds to its four transactions.
 * Each new block reads one more slot of the system contract that keeps past block hashes (EIP-2935), and the saved
 * chain data has 73 of those slots. A second trade moves the clock once more, which mines one more block. So a case
 * with two trades mines 67 here and not 68: with 68 its last read asks for a slot that isn't saved, and the run stops.
 * So does the case with three relayed calls and no trade, which mines two more blocks than one with a single call.
 */
export const setupBlocks = (trades: 0 | 1 | 2 = 1, gives = false) => trades === 2 || gives ? 67 : 68;
const market = AMOY_TRADE_CONTRACTS[1] as Hex;

export function recipe(creator: Hex, curator: Hex, chair: Hex, trade?: Holders, items: 1 | 2 = 1) {
  const own = !!trade?.sells;
  if (trade && (new Set([creator, curator, chair, trade.seller, trade.buyer].map(a => a.toLowerCase())).size !== (own ? 4 : 5) ||
      (own && creator.toLowerCase() !== trade.seller.toLowerCase())))
    throw Error("Duplicate fixture actor");
  const { salt, init, collection } = item(creator, items, own);
  const tx = (from: Hex, to: Hex, data: Hex) => Object.freeze({ from, to, data, gas: hex(6_000_000) });
  const clear = Object.freeze(trade?.permitted ? [trade.seller, trade.buyer] : trade?.cart ? [trade.buyer] : trade?.gives ? [trade.seller] : []);
  return Object.freeze({ collection, committee, store, clear, transactions: Object.freeze([
    tx(forwarder, factory, call("createCollection(bytes32,bytes)", salt, init)),
    tx(chair, committee, call("setMembers(address[],bool[])", [curator], [true])),
    tx(curator, committee, call("manageCollection(address,address,address,bytes[])", manager, forwarder, collection,
      [call("setApproved(bool)", true)])),
    ...(own ? [] : [tx(creator, collection, call("setMinters(address[],bool[])", [store], [true]))]),
    ...(trade?.cart ? [
      tx(trade.buyer, AMOY_MANA, call("approve(address,uint256)", store, maxUint256)),
    ] : trade && !trade.credits && !own ? [
      tx(creator, collection, call("issueTokens(address[],uint256[])", [trade.seller], [0n])),
    ] : []),
    ...(trade?.gives ? [
      tx(trade.seller, AMOY_MANA, call("approve(address,uint256)", store, maxUint256)),
      tx(trade.seller, AMOY_MANA, call("approve(address,uint256)", market, maxUint256)),
      tx(trade.seller, collection, call("setApprovalForAll(address,bool)", market, true)),
    ] : []),
    ...(trade?.permitted ? [
      tx(trade.seller, collection, call("setApprovalForAll(address,bool)", market, true)),
      tx(trade.buyer, AMOY_MANA, call("approve(address,uint256)", market, maxUint256)),
    ] : []),
  ]) });
}

type Plan = ReturnType<typeof recipe>;

export function setupCalls(plan: Plan, change: Rpc) {
  let index = 0;
  return {
    async send(request: unknown) {
      if (index < 0 || index >= plan.transactions.length || !isDeepStrictEqual(plan.transactions[index], request)) throw Error("Unexpected setup call");
      const tx = plan.transactions[index]!;
      const next = index + 1;
      index = -1;
      await change("anvil_setBalance", [tx.from, toHex(10n ** 20n)]);
      const before = await change("eth_blockNumber", []);
      let hash;
      try {
        await change("anvil_impersonateAccount", [tx.from]);
        hash = await change("eth_sendTransaction", [tx]);
      } finally {
        const stopped = await change("anvil_stopImpersonatingAccount", [tx.from]);
        if ((stopped !== null && stopped !== true) || !isDeepStrictEqual(await change("eth_accounts", []), []))
          throw Error("Impersonation did not end");
      }
      if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash)) throw Error("Setup returned no hash");
      for (let i = 0; await change("eth_blockNumber", []) === before; i++) {
        if (i >= 200) throw Error("No setup block");
        await sleep(50);
      }
      const receipt = await change("eth_getTransactionReceipt", [hash]) as { status: string; transactionHash: Hex };
      if (!receipt || receipt.status !== "0x1" || receipt.transactionHash !== hash) throw Error("Setup transaction failed");
      index = next;
    },
    finish() {
      if (index !== plan.transactions.length) throw Error("Incomplete Store setup");
      index = -1;
      return (async () => {
        for (const address of plan.clear) await change("anvil_setBalance", [address, "0x0"]);
      })();
    },
  };
}

// The fork source supplies only the pre-setup state. Anvil owns every later write.
export const mapping = (key: Hex | number, base: Hex | number) => keccak256(concat([word(BigInt(key)), word(BigInt(base))]));
export function tradeSlots(id: TradeId, { seller, buyer }: Pick<Holders, "seller" | "buyer">, creator: Hex) {
  if (!isTrade(id)) throw Error("Unexpected trade case");
  const bid = isOffer(id), { trades, permitted } = tradeCases[id];
  const [signer, caller] = bid ? [buyer, seller] : [seller, buyer];
  const sells = sellsItem(id), { collection } = item(creator, itemsOf(id), sells);
  const actors = [seller, buyer, creator, collection].map(v => v.toLowerCase());
  const targets = new Map<Hex, string>();
  const allow = (contract: string, key: Hex) => targets.set(key, contract.toLowerCase());
  // Fresh balances and B's sole allowance before setup approves the marketplace.
  for (const owner of [seller, buyer, creator]) allow(AMOY_MANA, mapping(owner, 0));
  allow(AMOY_MANA, mapping(market, mapping(buyer, 1)));
  // The buyer's own permission is a relayed call on the token, which reads and raises its nonce there.
  if (bid && !permitted) allow(AMOY_MANA, mapping(buyer, 10));
  if (tradeCases[id].end === "bought" || tradeCases[id].end === "credited") {
    // Before setup the buyer had allowed the Store nothing, and had signed nothing for it.
    allow(AMOY_MANA, mapping(store, mapping(buyer, 1)));
    allow(store, mapping(buyer, 2));
  }
  if (tradeCases[id].end === "revoked") {
    // Before setup the holder had allowed nobody, and had signed nothing for MANA or for the Store.
    for (const spender of [store, market, ...otherSpenders]) allow(AMOY_MANA, mapping(spender as Hex, mapping(seller, 1)));
    allow(AMOY_MANA, mapping(seller, 10));
    allow(store, mapping(seller, 2));
  }
  // tradeState checks both actors' signature indexes and meta-nonces on both sides of the sale.
  for (const actor of [seller, buyer]) {
    allow(market, mapping(actor, 4));
    allow(market, mapping(actor, 11));
  }
  if (!bid && !sells) {
    // The local collection did not exist in MarketplaceV2's orderByAssetId book at the pin.
    const first = BigInt(mapping(1, mapping(collection, 4)));
    for (let i = 0n; i < 5n; i++) allow(AMOY_TRADE_CONTRACTS[4], word(first + i));
  }
  const bound = new Set<Hex>();
  return {
    validate(fresh: ReadonlySet<string>) {
      if (new Set(actors).size !== (sells ? 3 : 4) || (sells && creator.toLowerCase() !== seller.toLowerCase()) || !actors.every(a => fresh.has(a)))
        throw Error("Unexpected trade actors");
    },
    target(key: Hex) { return targets.get(key); },
    bind(owner: Hex, digest: Hex, salt: Hex, listingHash?: Hex, price = 10n ** 18n) {
      const fields = listingHash === undefined ? [digest, salt] : [digest, salt, listingHash];
      if (bound.size >= trades || bound.has(digest) || owner !== signer || (listingHash !== undefined && bid) ||
          !fields.every(v => /^0x[0-9a-f]{64}$/i.test(v) && BigInt(v) !== 0n))
        throw Error("Unexpected local order");
      // Marketplace.getTradeId packs the salt and caller, then the single received asset.
      const tradeIdFor = (who: Hex) => {
        const prior = keccak256(concat([salt, who]));
        return keccak256(concat([prior, bid ? collection : AMOY_MANA, word(bid ? 1n : price)]));
      };
      const tradeId = tradeIdFor(caller);
      const key = mapping(signer, digest);
      bound.add(digest);
      // Checkout also checks the two older keys. This listing's signature is fresh, so neither
      // key could have been used or cancelled on the public chain at the pinned block.
      const keys = listingHash ? [key, listingHash, mapping(signer, listingHash)] : [key];
      for (const handle of keys) {
        allow(market, mapping(handle, 5)); // cancelledSignatures
        allow(market, mapping(handle, 6)); // signatureUses
      }
      allow(market, mapping(tradeId, 9)); // usedTradeIds
      if (listingHash !== undefined) {
        // The seller's page quotes its own listing. Its fresh salt had no used trade ID at the pin.
        allow(market, mapping(tradeIdFor(seller), 9));
        // The newly generated seller had given the marketplace no MANA allowance at the pin.
        allow(AMOY_MANA, mapping(market, mapping(seller, 1)));
      }
      return { key, tradeId };
    },
  };
}

/** What Settings asks the Sepolia fork: the fresh account had given none of these permissions at the pinned block. */
export function settingsSlots(holder: Hex) {
  const asked = ethereumPermissions.map(([contract, slot, who]) => ({ key: mapping(who as Hex, mapping(holder, slot)), contract: contract.toLowerCase() }));
  // Estates and NAMEs keep theirs at the same slot number, so one key can belong to both.
  return { targets(key: Hex) {
    const found = asked.filter(a => a.key === key).map(a => a.contract);
    return found.length ? found : undefined;
  } };
}

// Only local identities and the two beacon slots overwritten per one-second setup block.
export const beaconRoots = "0x000f3df6d732807ef1319fb7b8bb8522d0beac02";
export function addBeacon(ring: Set<bigint>, second: number) {
  const slot = BigInt(second % 8191);
  ring.add(slot).add(slot + 8191n);
}
export function fixtureReads(net: Network, fresh: Hex[], pinned: ReturnType<typeof replay>, timestamp?: number, relay = false, purchase = false, clock?: ReadonlySet<bigint>,
    trade?: ReturnType<typeof tradeSlots>, settings?: ReturnType<typeof settingsSlots>) {
  const ring = new Set<bigint>();
  if (timestamp !== undefined) for (let i = 1; i <= (net === "amoy" ? (purchase ? 73 : relay ? 72 : 70) : 12); i++) {
    addBeacon(ring, timestamp + i);
  }
  const local = new Set(fresh.map(a => a.toLowerCase()));
  if ((trade && net !== "amoy") || (settings && net !== "sepolia")) throw Error("Unexpected trade network");
  trade?.validate(local);
  const slots = new Set<string>();
  const contracts = net === "sepolia" ? [SEPOLIA_MANA] : trade ? [committee, factory] : [AMOY_MANA, committee, factory, ...(relay ? [store] : [])];
  if (net === "sepolia") {
    // The pinned token's balanceOf reads balances[owner] at mapping slot 1.
    for (const owner of fresh) slots.add(mapping(owner, 1));
  } else {
    for (const owner of fresh) {
      for (let i = 0; i < 16; i++) {
        const slot = mapping(owner, i);
        slots.add(slot);
        if (!trade) slots.add(mapping(store, slot));
      }
    }
  }
  return (method: string, params: unknown[]) => {
    const target = String(params[0]).toLowerCase();
    const tag = params.at(-1);
    const atPin = tag === hex(pins[net].block) || isPinnedHash(net, tag);
    if (atPin || tag === "latest") {
      if (params.length === 2 && local.has(target)) {
        if (method === "eth_getCode") return "0x";
        if (method === "eth_getBalance" || method === "eth_getTransactionCount") return "0x0";
      }
      if (params.length === 3 && method === "eth_getStorageAt") {
        const slot = BigInt(String(params[1]));
        // A trade slot must never fall through to a different contract's setup rules.
        const one = trade?.target(word(slot)), expected = one ? [one] : settings?.targets(word(slot));
        if (expected) {
          if (!expected.includes(target) || typeof params[0] !== "string" ||
              typeof params[1] !== "string" || !/^0x[0-9a-f]{1,64}$/i.test(params[1]) || !atPin) return pinned(method, params);
          return word(0);
        }
        if (local.has(target) || (target === beaconRoots && (ring.has(slot) || (net === "amoy" && clock?.has(slot))))) return word(0);
        if (contracts.some(c => c.toLowerCase() === target) && slots.has(word(slot))) return word(0);
      }
    }
    return pinned(method, params);
  };
}

// Only during fixture setup. At this pin the Polygon token uses mapping slot zero.
export async function fundProof(change: Rpc, buyer: Hex, relay: Hex, mana = 1) {
  const balance = mapping(buyer, 0);
  await change("anvil_setStorageAt", [AMOY_MANA, balance, word(BigInt(mana) * 10n ** 18n)]);
  await change("anvil_setBalance", [relay, toHex(10n ** 18n)]);
}

export async function provision(read: Rpc, change: Rpc, creator: Hex, curator: Hex, allowed: (owners: Hex[]) => boolean, trade?: Holders, items: 1 | 2 = 1) {
  const view = async (to: Hex, declaration: string, ...args: unknown[]) =>
    BigInt(String(await read("eth_call", [{ to, data: call(declaration, ...args) }, "latest"])));
  const owner = await view(factory, "owner()");
  const chair = await view(committee, "owner()");
  if (owner !== BigInt(forwarder) || !chair || await view(factory, "collectionsSize()") !== 386n ||
      BigInt(String(await read("eth_getStorageAt", [factory, "0x4", "latest"]))) !== 386n) throw Error("Unexpected factory state");
  const plan = recipe(creator, curator, toHex(chair, { size: 20 }), trade, items);
  const { collection, transactions } = plan;
  if (!allowed(transactions.map(tx => tx.from))) throw Error("Excluded setup actor");
  const gate = setupCalls(plan, change);
  await change("anvil_mine", ["0x1"]);
  await change("anvil_setStorageAt", [factory, word(4), word(0)]);
  await change("anvil_mine", ["0x1"]);
  if (await view(factory, "collectionsSize()") !== 0n) throw Error("Unexpected local collection count");
  for (const tx of transactions) await gate.send(tx);
  await gate.finish();
  await change("anvil_mine", [hex(setupBlocks(trade?.trades, trade?.gives) - transactions.length), "0x1"]);
  if (await view(factory, "collections(uint256)", 0n) !== BigInt(collection) ||
      await view(collection, "creator()") !== BigInt(creator) || await view(collection, "isApproved()") !== 1n ||
      await view(collection, "globalMinters(address)", store) !== BigInt(!trade?.sells) || await view(collection, "itemsCount()") !== BigInt(items))
    throw Error("Store fixture did not settle");
  for (let id = 0; id < items; id++) {
    const [, stock, sold, price, payee] = decodeAbiParameters(
      parseAbiParameters("string,uint256,uint256,uint256,address,string,string"),
      await read("eth_call", [{ to: collection, data: call("items(uint256)", BigInt(id)) }, "latest"]) as Hex);
    if (!stock || sold !== (trade && !trade.cart && !trade.credits && !trade.sells && !id ? 1n : 0n) || price !== 10n ** 18n || BigInt(payee) !== BigInt(creator))
      throw Error("Wrong Store stock, price or beneficiary");
  }
  if (trade?.sells) {
    if (await view(collection, "globalMinters(address)", market) !== 0n || await view(collection, "balanceOf(address)", trade.seller) !== 0n ||
        await view(collection, "balanceOf(address)", trade.buyer) !== 0n || await view(AMOY_MANA, "allowance(address,address)", trade.buyer, market) !== 0n)
      throw Error("Unexpected creator fixture");
  } else if (trade?.cart || trade?.credits) {
    if (await view(collection, "balanceOf(address)", trade.buyer) !== 0n ||
        await view(AMOY_MANA, "allowance(address,address)", trade.buyer, store) !== (trade.cart ? maxUint256 : 0n))
      throw Error("Unexpected cart fixture");
  } else if (trade && (await view(collection, "ownerOf(uint256)", 1n) !== BigInt(trade.seller) ||
      await view(collection, "balanceOf(address)", trade.seller) !== 1n ||
      await view(collection, "isApprovedForAll(address,address)", trade.seller, market) !== BigInt(trade.permitted || !!trade.gives) ||
      await view(AMOY_MANA, "allowance(address,address)", trade.buyer, market) !== (trade.permitted ? maxUint256 : 0n) ||
      (trade.gives && (await view(AMOY_MANA, "allowance(address,address)", trade.seller, store) !== maxUint256 ||
        await view(AMOY_MANA, "allowance(address,address)", trade.seller, market) !== maxUint256))))
    throw Error("Unexpected trade fixture");
  return collection;
}

export async function nativeBaseline(root: string, read: Rpc, actors: { address: Hex; nonce: number }[]) {
  const snapshot = async () => Promise.all(actors.map(async ({ address, nonce }) => {
    const current = await read("eth_getTransactionCount", [address, "latest"]);
    const pending = await read("eth_getTransactionCount", [address, "pending"]);
    const balance = await read("eth_getBalance", [address, "latest"]);
    if (current !== hex(nonce) || pending !== current || balance !== "0x0") throw Error("Unexpected native account state");
    return { current, pending, balance };
  }));
  const baseline = await snapshot();
  writeFileSync(join(root, "native-baseline"), JSON.stringify(baseline), { flag: "wx", flush: true, mode: 0o600 });
  return async () => {
    if (!isDeepStrictEqual(await snapshot(), baseline)) throw Error("Native account changed");
  };
}
