import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeAbiParameters, encodePacked, keccak256, toHex, type Hex } from "viem";
import { AMOY_TRADE_CONTRACTS } from "./contracts.mts";
import { AMOY } from "./places.mts";
import { hex, pins } from "./stack-cache.mts";
import { committee, fixtureReads, settingsSlots, item, store, tradeSlots, word, setupBlocks } from "./stack-store.mts";
import { tradeCases, type TradeId } from "./stack-plan.mts";

const actor = (n: number) => toHex(n, { size: 20 });
const [seller, buyer, creator, outsider] = [1, 2, 3, 4].map(actor);
const { mana, marketplace: market } = AMOY;
const legacy = AMOY_TRADE_CONTRACTS[4] as Hex;
const { collection } = item(creator);
const pin = hex(pins.amoy.block);
const hash = (key: Hex | number, base: Hex | number) =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [BigInt(key), BigInt(base)]));
const missing = () => { throw Error("missing"); };

for (const id of ["UC-11b", "UC-18a"] as const) test(id + " only serves this lane and its one bound order at the pin", () => {
  const bid = id === "UC-18a";
  const [signer, caller] = bid ? [buyer, seller] : [seller, buyer];
  const fresh = [creator, buyer, seller, collection];
  const slots = tradeSlots(id, { seller, buyer }, creator);
  const make = (list: Hex[], net: "amoy" | "sepolia" = "amoy") =>
    fixtureReads(net, list, missing, undefined, true, true, undefined, slots);
  assert.throws(() => make([creator, buyer, outsider, collection]));
  assert.throws(() => make(fresh, "sepolia"));
  const lookup = make(fresh);
  const read = (to: Hex, slot: Hex, block: unknown = pin) => lookup("eth_getStorageAt", [to, slot, block]);
  const deny = (to: Hex, slot: Hex) => assert.throws(() => read(to, slot), /missing/);
  const allowance = hash(market, hash(buyer, 1));
  assert.equal(read(mana, allowance), word(0));
  assert.equal(read(mana, allowance, { blockHash: pins.amoy.hash }), word(0));
  assert.throws(() => fixtureReads("amoy", fresh, missing)("eth_getStorageAt", [mana, allowance, pin]));
  for (const owner of [seller, buyer, creator]) assert.equal(read(mana, hash(owner, 0)), word(0));
  for (const owner of [seller, creator, outsider]) deny(mana, hash(market, hash(owner, 1)));
  for (const spender of [store, legacy, outsider]) deny(mana, hash(spender, hash(buyer, 1)));
  for (const to of [market, legacy, store, outsider, collection, committee]) deny(to, allowance);
  for (const block of [hex(pins.amoy.block + 1), "pending", "latest", "safe", "finalized",
    { blockHash: pins.sepolia.hash }, { blockHash: pins.sepolia.hash, requireCanonical: true },
    { blockHash: pins.amoy.hash, requireCanonical: "true" }, { blockHash: pins.amoy.hash, extra: true },
    { blockHash: pins.amoy.hash, requireCanonical: false, blockNumber: pin }])
    assert.throws(() => read(mana, allowance, block));
  for (const requireCanonical of [true, false]) {
    const tag = { blockHash: pins.amoy.hash, requireCanonical };
    assert.equal(read(mana, allowance, tag), word(0));
    assert.throws(() => read(market, allowance, tag));
    assert.throws(() => read(mana, hash(market, hash(seller, 1)), tag));
  }
  assert.throws(() => lookup("eth_getCode", [mana, allowance, pin]));
  deny(mana, word(BigInt(allowance) + 1n));
  for (const base of [4, 11]) {
    for (const owner of [seller, buyer]) {
      assert.equal(read(market, hash(owner, base)), word(0));
      deny(mana, hash(owner, base));
      deny(committee, hash(owner, base));
    }
    for (const owner of [creator, outsider]) deny(market, hash(owner, base));
  }
  const book = (asset: Hex, token: number, offset: number) => word(BigInt(hash(token, hash(asset, 4))) + BigInt(offset));
  for (let i = 0; i < 5; i++) {
    const key = book(collection, 1, i);
    if (bid) deny(legacy, key);
    else assert.equal(read(legacy, key), word(0));
    deny(legacy, book(collection, 2, i));
    deny(legacy, book(item(outsider).collection, 1, i));
    deny(market, key);
  }
  deny(legacy, book(collection, 1, 5));
  const digest = word(7), salt = word(8);
  const trade = (s: Hex, who: Hex, asset: Hex, units: bigint) => {
    const prior = keccak256(encodePacked(["bytes32", "address"], [s, who]));
    return keccak256(encodePacked(["bytes32", "address", "uint256"], [prior, asset, units]));
  };
  const asset = bid ? collection : mana, units = bid ? 1n : 10n ** 18n;
  const order = [hash(hash(signer, digest), 5), hash(hash(signer, digest), 6), hash(trade(salt, caller, asset, units), 9)];
  for (const key of order) deny(market, key);
  const price = 10n ** 18n;
  const quote = [
    [market, hash(trade(salt, seller, mana, price), 9)],
    [mana, hash(market, hash(seller, 1))],
  ] as const;
  for (const [to, key] of quote) deny(to, key);
  assert.throws(() => slots.bind(caller, digest, salt));
  const orderHash = keccak256(word(17));
  const older = (value: Hex) => [value, hash(signer, value)].flatMap(key => [hash(key, 5), hash(key, 6)]);
  for (const key of older(orderHash)) deny(market, key);
  if (bid) assert.throws(() => slots.bind(signer, digest, salt, orderHash));
  const bound = slots.bind(signer, digest, salt, bid ? undefined : orderHash);
  assert.equal(bound.tradeId, trade(salt, caller, asset, units));
  const proof = tradeSlots(id, { seller, buyer }, creator);
  proof.bind(signer, digest, salt);
  const proofRead = fixtureReads("amoy", fresh, missing, undefined, true, true, undefined, proof);
  for (const [to, key] of quote) {
    assert.throws(() => proofRead("eth_getStorageAt", [to, key, pin]), /missing/);
    if (bid) deny(to, key);
    else {
      assert.equal(read(to, key), word(0));
      assert.equal(read(to, key, { blockHash: pins.amoy.hash, requireCanonical: true }), word(0));
    }
    deny(to === market ? mana : market, key);
    for (const block of [hex(pins.amoy.block - 1), hex(pins.amoy.block + 1), "latest", "pending", "safe", "finalized",
      { blockHash: pins.sepolia.hash }, { blockHash: pins.amoy.hash, extra: true }])
      assert.throws(() => read(to, key, block), /missing/);
  }
  for (const other of [trade(salt, outsider, mana, price), trade(word(9), seller, mana, price),
    trade(salt, seller, mana, price + 1n), trade(salt, seller, outsider, price)]) deny(market, hash(other, 9));
  deny(mana, hash(outsider, hash(seller, 1)));
  deny(mana, hash(market, hash(outsider, 1)));
  for (const key of older(orderHash)) {
    if (bid) deny(market, key);
    else assert.equal(read(market, key, { blockHash: pins.amoy.hash, requireCanonical: true }), word(0));
    deny(AMOY_TRADE_CONTRACTS[2] as Hex, key);
    assert.throws(() => read(market, key, hex(pins.amoy.block + 1)), /missing/);
  }
  deny(market, hash(orderHash, 7));
  deny(market, hash(hash(caller, orderHash), 5));
  const another = keccak256(word(18));
  assert.throws(() => slots.bind(signer, word(9), salt, another));
  for (const key of older(another)) deny(market, key);
  for (const next of [[signer, digest, salt], [signer, word(9), salt], [caller, digest, salt], [signer, digest, word(9)]] as const)
    assert.throws(() => slots.bind(...next));
  for (const key of order) {
    assert.equal(read(market, key), word(0));
    deny(mana, key);
  }
  for (const base of [5, 6]) {
    deny(market, hash(hash(signer, word(9)), base));
    deny(market, hash(hash(caller, digest), base));
  }
  if (bid) deny(market, hash(trade(salt, signer, asset, units), 9));
  for (const other of [trade(word(9), caller, asset, units),
    trade(salt, caller, outsider, units), trade(salt, caller, asset, units + 1n)]) deny(market, hash(other, 9));
});

test("only the cases with two trades or three relayed calls start one block lower, to stay inside the saved block hashes", () => {
  assert.deepEqual(Object.entries(tradeCases).map(([id, { trades, end }]) => [id, setupBlocks(trades, end === "revoked")]), [["UC-02a", 68], ["UC-07b", 68], ["UC-07e", 68], ["UC-11b", 68], ["UC-13a", 68],
    ["UC-14a", 67], ["UC-15a", 68], ["UC-16a", 68], ["UC-17a", 68], ["UC-18a", 68], ["UC-20a", 68], ["UC-21a", 67], ["UC-22a", 68]]);
  assert.equal(setupBlocks(), 68);
});

test("only the case that gives the MANA permission reads the buyer's nonce on the token, and only UC-14a binds two orders", () => {
  const fresh = [creator, buyer, seller, collection];
  for (const id of ["UC-11b", "UC-13a", "UC-14a", "UC-15a", "UC-16a", "UC-17a", "UC-18a"] as const) {
    const slots = tradeSlots(id, { seller, buyer }, creator);
    const lookup = fixtureReads("amoy", fresh, missing, undefined, true, true, undefined, slots);
    const read = (to: Hex, slot: Hex) => lookup("eth_getStorageAt", [to, slot, pin]);
    if (id === "UC-16a") assert.equal(read(mana, hash(buyer, 10)), word(0));
    else assert.throws(() => read(mana, hash(buyer, 10)), /missing/);
    for (const who of [seller, creator, outsider]) assert.throws(() => read(mana, hash(who, 10)), /missing/);
    const signer = ["UC-16a", "UC-17a", "UC-18a"].includes(id) ? buyer : seller;
    slots.bind(signer, word(7), word(8));
    assert.throws(() => slots.bind(signer, word(7), word(8)));
    if (id === "UC-14a") {
      const price = 3n * 10n ** 18n / 2n;
      const key = hash(slots.bind(signer, word(9), word(10), word(11), price).key, 5);
      assert.equal(read(market, key), word(0));
      const prior = keccak256(encodePacked(["bytes32", "address"], [word(10), buyer]));
      assert.equal(read(market, hash(keccak256(encodePacked(["bytes32", "address", "uint256"], [prior, mana, price])), 9)), word(0));
    }
    assert.throws(() => slots.bind(signer, word(12), word(13)), /Unexpected local order/);
  }
});

test("only a purchase from the Store reads what its buyer allowed the Store and signed for it, and no case without a trade binds an order", () => {
  for (const id of Object.keys(tradeCases) as TradeId[]) {
    const cart = ["UC-07b", "UC-02a", "UC-07e"].includes(id), sells = id === "UC-22a", maker = sells ? seller : creator;
    const here = item(maker, id === "UC-07b" || id === "UC-07e" ? 2 : 1, sells).collection;
    const slots = tradeSlots(id, { seller, buyer }, maker);
    const lookup = fixtureReads("amoy", [creator, buyer, seller, here], missing, undefined, true, true, undefined, slots);
    const read = (to: Hex, slot: Hex) => lookup("eth_getStorageAt", [to, slot, pin]);
    const own: [Hex, Hex][] = [[mana, hash(store, hash(buyer, 1))], [store, hash(buyer, 2)]];
    for (const [to, key] of own) {
      if (cart) assert.equal(read(to, key), word(0));
      else assert.throws(() => read(to, key), /missing/);
      assert.throws(() => read(market, key), /missing/);
    }
    for (const who of [seller, creator, outsider]) for (const [to, key] of [[mana, hash(store, hash(who, 1))], [store, hash(who, 2)]] as [Hex, Hex][])
      if (id !== "UC-21a" || who !== seller) assert.throws(() => read(to, key), /missing/);
    // Only UC-21a reads all that its holder allowed, and the holder's nonce on MANA and on the Store.
    for (const [to, key] of [[mana, hash(store, hash(seller, 1))], [mana, hash(market, hash(seller, 1))], [mana, hash(seller, 10)], [store, hash(seller, 2)]] as [Hex, Hex][]) {
      if (id === "UC-21a") assert.equal(read(to, key), word(0));
      else assert.throws(() => read(to, key), /missing/);
    }
    if (!tradeCases[id].trades) for (const who of [seller, buyer]) assert.throws(() => slots.bind(who, word(7), word(8)), /Unexpected local order/);
  }
});

test("a creator's case binds its one sale at its own price, and only when the seller is the creator", () => {
  const { collection: own } = item(seller, 1, true), fresh = [buyer, seller, own];
  const slots = tradeSlots("UC-22a", { seller, buyer }, seller);
  const lookup = fixtureReads("amoy", fresh, missing, undefined, true, true, undefined, slots);
  const read = (to: Hex, slot: Hex) => lookup("eth_getStorageAt", [to, slot, pin]);
  assert.notEqual(own, item(seller).collection);
  const digest = word(7), salt = word(8), signature = word(9), price = 2n * 10n ** 17n;
  const uses = hash(hash(seller, digest), 6), id = (units: bigint) => {
    const prior = keccak256(encodePacked(["bytes32", "address"], [salt, buyer]));
    return hash(keccak256(encodePacked(["bytes32", "address", "uint256"], [prior, mana, units])), 9);
  };
  for (const key of [uses, id(price)]) assert.throws(() => read(market, key), /missing/);
  assert.throws(() => slots.bind(buyer, digest, salt, signature, price));
  slots.bind(seller, digest, salt, signature, price);
  for (const key of [uses, id(price)]) assert.equal(read(market, key), word(0));
  assert.throws(() => read(market, id(10n ** 18n)), /missing/);
  assert.throws(() => slots.bind(seller, word(10), word(11), word(12), price), /Unexpected local order/);
  // The older book holds orders for a token, and this item has none.
  assert.throws(() => read(legacy, hash(1, hash(own, 4))), /missing/);
  const wrong = tradeSlots("UC-22a", { seller, buyer }, creator);
  assert.throws(() => fixtureReads("amoy", [creator, buyer, seller, item(creator, 1, true).collection], missing, undefined, true, true, undefined, wrong), /actors/);
});

test("Settings reads only the permissions that its fresh account never gave, each in its own contract", () => {
  const mapped = (who: string, n: number) => hash(who as Hex, hash(seller, n));
  // On Ethereum: 21 slots, and the slot number of each contract's mapping as its saved code reads it.
  const sellers = ["0x257db44ac97789c16ab277eae87dcde0c246cc9f", "0x1b67d0e31eeb6b52d8eeed71d3616c2f5b33b8e7",
    "0x54bdd3ffc1448bdab0251f05dd554eec803adb2f", "0xccf0c17da6cd68041b1bf0f7e015767242077d8c"];
  const bid = "0x2c2835b95852fd975e087b3b25297322728792e2", rentals = "0xe70db6319e9cee3f604909bdade58d1f5c1cf702", names = "0xd2046364317c21fa8d121d84185c39e6e910cf89";
  const asked: [Hex, number, string[]][] = [
    ["0xfa04d2e2ba9aec166c93dfeeba7427b2303befa9", 2, [...sellers, bid, rentals, names]], ["0x42f4ba48791e2de32f5fbf553441c2672864bb33", 11, [...sellers, rentals]],
    ["0x369a7fbe718c870c79f99fb423882e8dd8b20486", 4, [...sellers, rentals]], ["0x7518456ae93eb98f3e64571b689c626616bb7f30", 4, sellers]];
  const make = (own: boolean) => fixtureReads("sepolia", [creator, buyer, seller, collection], missing, undefined, true, true, undefined, undefined, own ? settingsSlots(seller) : undefined);
  const lookup = make(true), other = make(false), at = hex(pins.sepolia.block);
  let count = 0;
  for (const [to, n, whose] of asked) for (const who of whose) {
    const key = mapped(who, n);
    assert.equal(lookup("eth_getStorageAt", [to, key, at]), word(0));
    count++;
    assert.throws(() => other("eth_getStorageAt", [to, key, at]), /missing/);
    assert.throws(() => lookup("eth_getStorageAt", [to, key, "latest"]), /missing/);
    // Estates and NAMEs share their slot number, and so the key of each marketplace.
    for (const [wrong, m, theirs] of asked) if (wrong !== to && (m !== n || !theirs.includes(who))) assert.throws(() => lookup("eth_getStorageAt", [wrong, key, at]), /missing/);
    for (const bad of [hash(who as Hex, hash(buyer, n)), mapped(who, n + 1), hash(seller, hash(who as Hex, n))]) assert.throws(() => lookup("eth_getStorageAt", [to, bad, at]), /missing/);
  }
  assert.equal(count, 21);
  for (const [to, who] of [[asked[3][0], rentals], [asked[1][0], bid], [asked[2][0], names]]) assert.throws(() => lookup("eth_getStorageAt", [to, mapped(who, to === asked[1][0] ? 11 : 4), at]), /missing/);
  assert.throws(() => fixtureReads("amoy", [seller], missing, undefined, true, true, undefined, undefined, settingsSlots(seller)), /network/);
  // On Amoy: what the same account let ten contracts spend.
  const spenders = [store, market, sellers[1], "0x6ab20ae56673ed65f520b7be332aeb61b3ed727d", legacy, "0x4b66eab79cc03a96fb6275cfcdf23c0db431606d",
    "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c", "0x8052a560e6e6ac86eeb7e711a4497f639b322fb3", "0x5309ae874fc4eb21adcd63f8b6c3f766cc3b1849", "0x7d7c0b9d97385bada5fec6861e97d0df414af3c3"];
  for (const id of ["UC-21a", "UC-20a"] as const) {
    const amoy = fixtureReads("amoy", [creator, buyer, seller, collection], missing, undefined, true, true, undefined, tradeSlots(id, { seller, buyer }, creator));
    for (const who of spenders) {
      const read = (to: Hex, key: Hex) => amoy("eth_getStorageAt", [to, key, pin]);
      if (id === "UC-21a") assert.equal(read(mana, mapped(who, 1)), word(0));
      else assert.throws(() => read(mana, mapped(who, 1)), /missing/);
      assert.throws(() => read(market, mapped(who, 1)), /missing/);
    }
    assert.throws(() => amoy("eth_getStorageAt", [mana, mapped(outsider, 1), pin]), /missing/);
  }
});
