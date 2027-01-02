import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, pad, toEventSelector, toFunctionSelector, toHex, zeroHash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { envelope, exactCall, one, type Terms } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { AMOY } from "./places.mts";
import { terms } from "./stack-send.mts";
import { store } from "./stack-store.mts";
import { digest, header, hex, pins, type Read } from "./stack-cache.mts";
import { creditStops, creditCall, creditHash, creditMoves, creditSlotReads, creditSlots, creditSlotsProblem, creditsReads, creditState, oneCredit, refusedCredits, signerSlot } from "./stack-credits.mts";
import { settingsEndpoint, settingsReads } from "./stack-settings.mts";
import { DEFAULT_RPC } from "./wallet.mts";

test("the Credits supplement asks only for the contract's code, once, and adds it to the saved rows", t => {
  const manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c";
  assert.deepEqual(creditsReads(), [{ method: "eth_getCode", params: [manager, hex(pins.amoy.block)] }]);
  const dir = mkdtempSync(join(tmpdir(), "credits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), kept = join(dir, refusedCredits), runner = join(dir, "controlled.mjs"), count = join(dir, "count");
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block) };
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, hex(80002)], [header("amoy"), block]];
  const save = (x: unknown[]) => JSON.stringify({ rows: x, checksum: digest(JSON.stringify(x)) });
  const command = new URL("../prepare-cache.mts", import.meta.url).href;
  function run({ at = 0, reply = "", url = DEFAULT_RPC[80002], list = creditsReads(), before = save(rows), net = "amoy" } = {}) {
    writeFileSync(file, before);
    writeFileSync(count, "");
    writeFileSync(runner, `
      import { appendFileSync } from "node:fs";
      globalThis.fetch = async (_, { body }) => {
        const { id, method } = JSON.parse(body);
        appendFileSync(${JSON.stringify(count)}, method + "\\n");
        const ok = result => Response.json({ jsonrpc: "2.0", id, result });
        if (id === ${at}) { ${reply} }
        return ok(method === "eth_chainId" ? "${hex(80002)}" : method === "eth_getCode" ? "0x1234" : ${JSON.stringify(block)});
      };
      await import(${JSON.stringify(command)});
    `);
    const child = spawnSync(process.execPath, [runner, net, dir, "--credits-code"], { env: {}, input: url + "\n" + JSON.stringify(list), encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, child.stderr ? 1 : 0);
    if (child.stderr) assert.equal(readFileSync(file, "utf8"), before);
    return [child.stderr.trim().replace("Cache preparation failed at ", ""), readFileSync(count, "utf8").split("\n").length - 1, readdirSync(dir).includes(refusedCredits)];
  }
  assert.deepEqual(run(), ["", 3, false]);
  const added = JSON.parse(readFileSync(file, "utf8")).rows;
  assert.deepEqual(added, [...rows, [creditsReads()[0], "0x1234"]]);
  // Nothing is asked when the address, the list, the network or the saved file isn't the agreed one, or when the code is already there.
  assert.deepEqual(run({ before: save(added) }), ["saved cache", 0, false]);
  assert.deepEqual(run({ before: JSON.stringify(rows) }), ["saved cache", 0, false]);
  for (const url of [settingsEndpoint, DEFAULT_RPC[80002] + "/", "http://127.0.0.1:1/"]) assert.deepEqual(run({ url }), ["endpoint (refused)", 0, false]);
  const [code] = creditsReads();
  for (const list of [[], [code, code], [code, { method: "eth_getBalance", params: code.params }], settingsReads(), [{ ...code, params: [manager, "latest"] }]])
    assert.deepEqual(run({ list }), ["read list", 0, false]);
  assert.deepEqual(run({ net: "sepolia" }), ["Cache preparation refused or incomplete", 0, false]);
  // A failed check keeps the answers apart, readable by their owner alone, and they stop any other try.
  assert.deepEqual(run({ at: 3, reply: 'return ok("0x");' }), ["contracts (CreditsManager has no code)", 3, true]);
  assert.equal(statSync(kept).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(kept, "utf8")), [...rows, [code, "0x"]]);
  assert.deepEqual(run(), ["earlier refused answers", 0, true]);
});

/** A list that passes every check, in the order of the note. The block is in hour 500000, and that hour credited 3 MANA. */
const timestamp = toHex(500_000 * 3600 + 120);
const fine = [5n, 1n, 0n, 1n, 5n * one, 3n * one, 500_000n, 1n, 0n, 0n, 0n, 0n, 2n * one, 0n];

test("the 14 reads are the cleared ones, and each value is what the payment needs", () => {
  const manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c", store = "0xe36abc9ec616c83caaa386541380829106149d68", block = "0x361d8a0";
  const at = (type: string, key: Hex, slot: Hex | bigint) =>
    keccak256(encodeAbiParameters([{ type }, { type: "bytes32" }], [key, typeof slot === "bigint" ? toHex(slot, { size: 32 }) : slot]));
  const executor = (who: Hex) => keccak256((pad("0xfd165a73", { dir: "right", size: 32 }) + at("address", who, 14n).slice(2)) as Hex);
  const slots: [string, Hex][] = [
    ...(["0x1", "0x2", "0x9", "0xa", "0xb", "0xc", at("address", store, 13n),
      // PASS_THROUGH_EXECUTORS in settlement.rs.
      executor("0x84c682b1b862859730446bca5b853a5693aefc84"), executor("0xc9a9c416fbfd424d09e3f905142799abb10c2fa7"), executor("0x5e359ebd4cc379f46020fac720261dc9c1d80404"),
    ] as Hex[]).map(slot => [manager, slot] as [string, Hex]),
    [AMOY.mana.toLowerCase(), at("address", manager, 0n)], [AMOY.mana.toLowerCase(), at("address", store, at("address", manager, 1n))],
  ];
  assert.deepEqual(creditSlotReads(), [{ method: "eth_getBalance", params: [manager, block] }, { method: "eth_getTransactionCount", params: [manager, block] },
    ...slots.map(([contract, slot]) => ({ method: "eth_getStorageAt", params: [contract, toHex(BigInt(slot)), block] }))]);
  const problem = (change: Record<number, bigint> = {}) => creditSlotsProblem([[{ method: "eth_chainId", params: [] }, "0x13882"], [header("amoy"), { timestamp }],
    ...creditSlotReads().map((r, i): [Read, unknown] => [r, toHex(change[i + 1] ?? fine[i], { size: 32 })])]);
  // Numbered as in the list.
  for (const ok of [{}, { 1: 0n, 2: 0n }, { 1: 9n ** 9n }, { 14: maxUint256 }, { 7: 0n, 6: 5n * one }, { 7: 499_999n, 6: 5n * one }, { 5: 2n * one, 6: 0n }] as Record<number, bigint>[]) assert.equal(problem(ok), undefined);
  for (const [change, says] of [
    [{ 3: 1n }, /paused/], [{ 4: 0n }, /locked/], [{ 4: 2n }, /locked/], [{ 5: 2n * one - 1n }, /limit is under 2 MANA/], [{ 7: 500_001n }, /after the block/],
    [{ 6: 3n * one + 1n }, /is left of its hourly limit/], [{ 6: 6n * one }, /is left of its hourly limit/],
    [{ 8: 0n }, /switches/], [{ 8: 256n }, /switches/], [{ 8: 257n }, /switches/], [{ 9: 1n }, /marketplace/],
    [{ 10: 1n }, /executor 1/], [{ 11: 1n }, /executor 2/], [{ 12: 1n }, /executor 3/], [{ 13: 2n * one - 1n }, /it has under 2 MANA/],
  ] as [Record<number, bigint>, RegExp][]) assert.match(problem(change) ?? "", says);
  assert.match(creditSlotsProblem([[{ method: "eth_chainId", params: [] }, "0x13882"], [header("amoy"), { timestamp }]]) ?? "", /incomplete/);
});

test("the 14 reads are asked once, in 16 requests, and only their rows are added", t => {
  const dir = mkdtempSync(join(tmpdir(), "credit-slots-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "amoy.json"), runner = join(dir, "controlled.mjs"), count = join(dir, "count"), list = creditSlotReads();
  const block = { hash: pins.amoy.hash, number: hex(pins.amoy.block), timestamp };
  const rows: [Read, unknown][] = [[{ method: "eth_chainId", params: [] }, hex(80002)], [header("amoy"), block], [creditsReads()[0], "0x1234"]];
  const save = (x: unknown[]) => JSON.stringify({ rows: x, checksum: digest(JSON.stringify(x)) });
  const answers = (values: bigint[]) => [hex(80002), block, ...values.map((v, i) => toHex(v, i > 1 ? { size: 32 } : {}))];
  const command = new URL("../prepare-cache.mts", import.meta.url).href;
  function run(values = fine, asked: Read[] = list) {
    writeFileSync(file, save(rows));
    writeFileSync(runner, `
      import { appendFileSync } from "node:fs";
      const answers = ${JSON.stringify(answers(values))};
      globalThis.fetch = async (_, { body }) => {
        const { id, method, params } = JSON.parse(body);
        appendFileSync(${JSON.stringify(count)}, JSON.stringify({ method, params }) + "\\n");
        return Response.json({ jsonrpc: "2.0", id, result: answers[id - 1] });
      };
      await import(${JSON.stringify(command)});
    `);
    writeFileSync(count, "");
    const child = spawnSync(process.execPath, [runner, "amoy", dir, "--credits-slots"], { env: {}, input: DEFAULT_RPC[80002] + "\n" + JSON.stringify(asked), encoding: "utf8", timeout: 5000 });
    return { says: child.stderr.trim(), asked: readFileSync(count, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)), rows: JSON.parse(readFileSync(file, "utf8")).rows, kept: readdirSync(dir).includes(refusedCredits) };
  }
  const good = run();
  assert.deepEqual([good.says, good.kept], ["", false]);
  assert.deepEqual(good.asked, [rows[0][0], rows[1][0], ...list]);
  assert.deepEqual(good.rows, [...rows, ...list.map((r, i) => [r, answers(fine)[i + 2]])]);
  for (const other of [list.slice(1), [...list].reverse(), [...list, creditsReads()[0]], creditsReads()])
    assert.deepEqual(run(fine, other), { says: "Cache preparation failed at read list", asked: [], rows, kept: false });
  // Too little MANA: everything was asked, nothing is saved, and the answers stay apart.
  const poor = run(fine.with(12, one));
  assert.deepEqual([poor.says, poor.asked.length, poor.rows, poor.kept], ["Cache preparation failed at contracts (it has under 2 MANA)", 16, rows, true]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, refusedCredits), "utf8")).length, 16);
  const again = run();
  assert.deepEqual([again.says, again.asked.length], ["Cache preparation failed at earlier refused answers", 0]);
});

const a = privateKeyToAccount(generatePrivateKey()), signer = privateKeyToAccount(generatePrivateKey());
const collection = ("0x" + "11".repeat(20)) as Hex, manager = "0xb65fd692d15c30c3adcacdd5ccf80e1facecfc7c";
const line = (itemId: string) => ({ contractAddress: collection, itemId });
/** What the node answers for these items, signed as the contract reads it. */
async function answerFor(ids: string[], change: { value?: bigint; expires?: number; salt?: string; by?: typeof signer; who?: Hex } = {}) {
  const value = change.value ?? 1_020_000_000_000_000_000n * BigInt(ids.length), salt = change.salt ?? "0x" + "ab".repeat(32);
  const expires = change.expires ?? Math.floor(Date.now() / 1000) + 290;
  const raw = creditHash(change.who ?? a.address, { value, expires: BigInt(expires), salt });
  const signature = await (change.by ?? signer).signMessage({ message: { raw } }), amount = String(value);
  return { credit: { id: salt, amount, availableAmount: amount, expiresAt: expires, signature, contract: manager },
    maxCreditedValue: amount, usdCents: 30 * ids.length, oracleRate: "25",
    ...(ids.length > 1 && { lines: ids.map(itemId => ({ usdCents: 30, tradeId: null, ...line(itemId), name: null })) }) };
}
const desk = (ids: string[]) => oneCredit({ account: a.address, signer: signer.address, items: ids.map(id => collection + ":" + id) });
const ask = (ids: string[]) => ids.length > 1 ? { items: ids.map(line) } : line(ids[0]);

for (const ids of [["0"], ["0", "1"]]) test("the credit for " + ids.length + " is taken once, used once, and pays exactly those items", async () => {
  const credits = desk(ids);
  assert.throws(() => credits.use());
  const mine = desk(ids), answer = await answerFor(ids);
  await mine.issue(ask(ids), answer);
  const credit = mine.use();
  assert.throws(() => mine.use());
  const terms = { id: "UC-02a", account: a.address, collection, items: ids } as Terms;
  // The page picks the salt and the expiry of the inner call. Everything else is fixed.
  const page = encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{ credits: [], creditsSignatures: [], customExternalCallSignature: "0x",
    maxUncreditedValue: 0n, maxCreditedValue: 0n, externalCall: { target: collection, selector: "0x00000000", data: "0x",
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86400), salt: ("0x" + "cd".repeat(32)) as Hex } }] });
  const { args: [use] } = decodeFunctionData({ abi: CALLS, data: await exactCall(terms, "credits", page, credit) }) as unknown as
    { args: [{ credits: { value: bigint; salt: string }[]; creditsSignatures: string[]; maxUncreditedValue: bigint; maxCreditedValue: bigint }] };
  assert.deepEqual([use.credits.length, use.credits[0].value, use.credits[0].salt, use.creditsSignatures, use.maxUncreditedValue, use.maxCreditedValue],
    [1, BigInt(answer.credit.amount), answer.credit.id, [answer.credit.signature], 0n, BigInt(answer.credit.amount)]);
  // A second answer is refused, even the same one.
  const again = desk(ids);
  await again.issue(ask(ids), answer);
  await assert.rejects(again.issue(ask(ids), answer));
  assert.throws(() => again.use());
});

test("a credit that differs in anything is refused, and leaves nothing to use", async () => {
  const now = () => Math.floor(Date.now() / 1000), good = () => answerFor(["0"]), other = privateKeyToAccount(generatePrivateKey());
  const edit = async (change: (x: Awaited<ReturnType<typeof good>>) => unknown) => { const x = structuredClone(await good()); change(x); return x; };
  const wrong: [string, unknown, unknown][] = [
    ["the bare price", ask(["0"]), await answerFor(["0"], { value: 10n ** 18n })],
    ["one wei more", ask(["0"]), await answerFor(["0"], { value: 1_020_000_000_000_000_001n })],
    ["two items' value", ask(["0"]), await answerFor(["0"], { value: 2_040_000_000_000_000_000n })],
    ["an expired one", ask(["0"]), await answerFor(["0"], { expires: now() })],
    ["one that lasts too long", ask(["0"]), await answerFor(["0"], { expires: now() + 330 })],
    ["an empty salt", ask(["0"]), await answerFor(["0"], { salt: zeroHash })],
    ["a short salt", ask(["0"]), await edit(x => { x.credit.id = x.credit.id.slice(0, -2); })],
    ["another signer", ask(["0"]), await answerFor(["0"], { by: other })],
    ["another person's", ask(["0"]), await answerFor(["0"], { who: other.address })],
    ["another salt under the signature", ask(["0"]), await edit(x => { x.credit.id = "0x" + "ef".repeat(32); })],
    ["another manager", ask(["0"]), await edit(x => { x.credit.contract = collection; })],
    ["a lower limit", ask(["0"]), await edit(x => { x.maxCreditedValue = "1"; })],
    ["part of it gone", ask(["0"]), await edit(x => { x.credit.availableAmount = "1"; })],
    ["another charge", ask(["0"]), await edit(x => { x.usdCents = 25; })],
    ["a field more", ask(["0"]), await edit(x => { Object.assign(x.credit, { note: "x" }); })],
    ["another item", ask(["1"]), await good()],
    ["a listing", { ...line("0"), tradeId: "x" }, await good()],
    ["two items asked", ask(["0", "1"]), await good()],
    ["other lines", ask(["0"]), await edit(x => { Object.assign(x, { lines: [] }); })],
  ];
  for (const [why, asked, answer] of wrong) {
    const credits = desk(["0"]);
    await assert.rejects(credits.issue(asked, answer), why);
    assert.throws(() => credits.use(), why);
    await assert.rejects(credits.issue(ask(["0"]), await good()), why + ", then a good one");
  }
});

test("the signed margin and the Credits taken follow the node's own rules", async () => {
  const shop = new URL("../../../services/catalyst/", import.meta.url), source = (file: string) => readFileSync(new URL(file, shop), "utf8");
  const only = (file: string, pattern: RegExp) => {
    const found = [...source(file).matchAll(pattern)];
    assert.equal(found.length, 1, String(pattern));
    return found[0][1];
  };
  assert.equal(only("shop/src/credits/batch.rs", /^pub const DEFAULT_ORACLE_BUFFER_BPS: u32 = (\d+);$/gm), "200");
  assert.equal(only("shop/src/credits/batch.rs", /^pub const DEFAULT_CAP_HEADROOM_PCT: u32 = (\d+);$/gm), "100");
  const perCredit = Number(only("shop/src/types.rs", /^    pub const CENTS_PER_CREDIT: i64 = (\d+);$/gm));
  const rate = Number(only("examples/shop_local.rs", /VALUES \('local-fixture',(0\.\d+)\)/g));
  // The node rounds each item up to whole cents and then to whole Credits, and only then adds them. Its 2% is not in it.
  const taken = (prices: number[]) => prices.reduce((sum, mana) => sum + Math.ceil(Math.ceil(mana * rate * 100) / perCredit), 0);
  assert.deepEqual([taken([1]), taken([1, 1])], [3, 6]);
  for (const ids of [["0"], ["0", "1"]]) {
    const answer = await answerFor(ids), total = one * BigInt(ids.length);
    assert.equal(answer.usdCents, taken(ids.map(() => 1)) * perCredit);
    assert.equal(answer.credit.amount, String(total * 10_200n / 10_000n));
    await desk(ids).issue(ask(ids), answer);
  }
});

const word = (n: bigint) => toHex(n, { size: 32 }), zero = "0x0000000000000000000000000000000000000000";
const inner = (salt: Hex, lasts = 86400) => encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{ credits: [], creditsSignatures: [], customExternalCallSignature: "0x",
  maxUncreditedValue: 0n, maxCreditedValue: 0n, externalCall: { target: collection, selector: "0x00000000", data: "0x", expiresAt: BigInt(Math.floor(Date.now() / 1000) + lasts), salt } }] });
async function spending(ids: string[]) {
  const order = { ...terms(a.address, collection), id: "UC-02a", items: ids, other: privateKeyToAccount(generatePrivateKey()).address };
  const credits = desk(ids);
  await credits.issue(ask(ids), await answerFor(ids));
  return { order, credit: credits.use() };
}

test("the relayed payment is only the run's credit for the case's items", async () => {
  const { order, credit } = await spending(["0", "1"]);
  const data = await exactCall(order, "credits", inner(word(5n)), credit), asked = envelope(order, "credits", data, true);
  const call = await creditCall(order, asked, credit, 9n);
  assert.deepEqual([call.data, call.target, call.account, call.packed, call.cap], [data, manager, a.address, true, 9n]);
  assert.deepEqual([call.typed.domain.name, call.typed.domain.version, call.typed.message.nonce], ["Decentraland Credits", "1.0.0", "0"]);
  await call.check(data);
  await assert.rejects(call.check(inner(word(5n))));
  const change = async (items: string[], other = credit, call = inner(word(5n))) =>
    envelope(order, "credits", await exactCall({ ...order, items }, "credits", call, other), true);
  for (const bad of [
    envelope(order, "credits", inner(word(5n)), true),
    await change(["0"]), await change(["1", "0"]),
    await change(["0", "1"], { ...credit, salt: word(9n) }),
    await change(["0", "1"], { ...credit, value: credit.value + 1n, most: credit.most + 1n }),
    { ...asked, message: { ...asked.message, nonce: "1" } },
    { ...asked, message: { ...asked.message, from: collection } },
    { ...asked, domain: { ...asked.domain, verifyingContract: collection } },
  ]) await assert.rejects(creditCall(order, bad, credit, 9n));
  // The inner call lasts a day, and its salt is never zero.
  for (const own of [inner(zeroHash), inner(word(5n), 3600)])
    await assert.rejects(creditCall(order, envelope(order, "credits", own, true), credit, 9n));
});

const topics = {
  moved: toEventSelector("Transfer(address,address,uint256)"), allowed: toEventSelector("Approval(address,address,uint256)"),
  // As the deployed contract wrote them in a payment on an offline chain.
  used: "0xa68d6ae15d7c3b8ca4d13dbccb4762b825753f5bbafab66b88d893af0c1b7179", closed: "0xbf0c0494baf6ed7e1481b0ec6d3ed75f70442f3ac8d509e54e80251640471373",
} as const;

test("the manager pays exactly the price, A pays nothing, and the credit is spent once", async () => {
  const { order, credit } = await spending(["0", "1"]);
  const creator = privateKeyToAccount(generatePrivateKey()).address, collector = privateKeyToAccount(generatePrivateKey()).address;
  const rates = { collector, payee: creator, fee: 25_000n };
  const paid = (to: Hex, amount: bigint, from: Hex = manager) => ({ address: AMOY.mana, topics: [topics.moved, pad(from), pad(to)], data: word(amount) });
  const copy = (token: Hex) => ({ address: collection, topics: [topics.moved, pad(zero), pad(a.address), token], data: "0x" });
  const second = ("0x" + "0".repeat(9) + "1" + "0".repeat(53) + "1") as Hex;
  const spent = { address: manager, topics: [topics.used, pad(a.address), creditHash(a.address, credit)],
    data: word(2_040_000_000_000_000_000n) + word(credit.expires).slice(2) + credit.salt.slice(2) + word(2_000_000_000_000_000_000n).slice(2) };
  const end = { address: manager, topics: [topics.closed, pad(a.address)], data: word(2_000_000_000_000_000_000n) + word(2_000_000_000_000_000_000n).slice(2) };
  const good = [
    { address: AMOY.mana, topics: [topics.allowed, pad(manager), pad(store)], data: word(0n) },
    paid(creator, 975_000_000_000_000_000n), copy(word(1n)), paid(creator, 975_000_000_000_000_000n), copy(second), paid(collector, 50_000_000_000_000_000n), spent, end,
  ];
  const verify = (logs: unknown[], of = credit) => creditMoves(logs as never, order, rates, of);
  verify(good);
  const swap = (i: number, log: unknown) => good.map((x, n) => n === i ? log : x);
  for (const bad of [
    [], good.slice(0, -1), good.toSpliced(6, 1), [...good, end], [...good, spent], [...good, paid(a.address, 1n)], good.toSpliced(4, 1),
    swap(1, paid(creator, 975_000_000_000_000_000n, a.address)), swap(5, paid(collector, 50_000_000_000_000_001n)),
    swap(6, { ...spent, address: collection }), swap(6, { ...spent, topics: [topics.used, pad(creator), spent.topics[2]] }),
    swap(6, { ...spent, data: spent.data.slice(0, -1) + "1" }), swap(6, { ...spent, topics: [topics.used, pad(a.address), credit.salt] }),
    // The credit covered 1 wei less than the price, or none of it.
    swap(7, { ...end, data: word(2_000_000_000_000_000_000n) + word(1_999_999_999_999_999_999n).slice(2) }),
    swap(7, { ...end, data: word(2_000_000_000_000_000_000n) + word(0n).slice(2) }),
  ]) assert.throws(() => verify(bad));
  assert.throws(() => verify(good, { ...credit, salt: word(3n) }));
});

test("the state of a payment with Credits is exact before and after it", async () => {
  const relay = privateKeyToAccount(generatePrivateKey()).address, creator = privateKeyToAccount(generatePrivateKey()).address;
  const collector = privateKeyToAccount(generatePrivateKey()).address;
  const order = { ...terms(a.address, collection), id: "UC-07e", items: ["0", "1"], other: privateKeyToAccount(generatePrivateKey()).address };
  const second = (1n << 216n) | 1n, start = 7n * one;
  function chain(sent: bigint, change: Record<string, bigint> = {}) {
    const key = (to: Hex, name: string, ...args: (Hex | bigint)[]) => to.toLowerCase() + toFunctionSelector(name) + args.map(v => pad(typeof v === "bigint" ? toHex(v) : v).slice(2).toLowerCase()).join("");
    const values: Record<string, bigint> = {
      nonce: sent, storeNonce: 0n, mana: 0n, copies: 2n * sent, first: BigInt(a.address), second: BigInt(a.address),
      funds: start - 2n * one * sent, allowance: sent ? 0n : 5n, token: BigInt(AMOY.mana), collector: BigInt(collector), fee: 25_000n, relay: sent, ...change };
    const calls: Record<string, string> = {
      [key(manager, "getNonce(address)", a.address)]: "nonce", [key(store, "getNonce(address)", a.address)]: "storeNonce",
      [key(AMOY.mana, "balanceOf(address)", a.address)]: "mana", [key(collection, "balanceOf(address)", a.address)]: "copies",
      [key(collection, "ownerOf(uint256)", 1n)]: "first", [key(collection, "ownerOf(uint256)", second)]: "second",
      [key(AMOY.mana, "balanceOf(address)", manager)]: "funds", [key(AMOY.mana, "allowance(address,address)", manager, store)]: "allowance",
      [key(store, "acceptedToken()")]: "token", [key(store, "feeOwner()")]: "collector", [key(store, "fee()")]: "fee",
    };
    return async (method: string, params: unknown[]) => {
      if (method === "eth_blockNumber") return "0x9";
      if (method === "eth_getBalance") return "0x5";
      if (method === "eth_getTransactionCount") return toHex(values.relay);
      const [{ to, data }] = params as [{ to: string; data: string }], name = calls[to.toLowerCase() + data.toLowerCase()];
      assert.ok(method === "eth_call" && name, "an unexpected read");
      return word(values[name]);
    };
  }
  const state = (sent: 0 | 1, change?: Record<string, bigint>) => creditState(chain(BigInt(sent), change), order, relay, creator, sent);
  const before = await state(0), after = await state(1);
  assert.deepEqual(before, after);
  assert.equal(before.rates.funds, start);
  // One wei more or less from the manager changes what the guard compares.
  assert.notDeepEqual((await state(1, { funds: start - 2n * one - 1n })).rates, before.rates);
  for (const [sent, change] of [
    [0, { nonce: 1n }], [0, { storeNonce: 1n }], [0, { mana: 1n }], [0, { copies: 1n }], [0, { funds: 2n * one - 1n }], [0, { token: 1n }], [0, { fee: 1_000_000n }],
    [0, { collector: 0n }], [0, { collector: BigInt(manager) }], [0, { relay: 1n }],
    [1, { nonce: 0n }], [1, { nonce: 2n }], [1, { mana: 1n }], [1, { copies: 1n }], [1, { copies: 3n }], [1, { second: BigInt(creator) }], [1, { allowance: maxUint256 }], [1, { relay: 0n }],
  ] as [0 | 1, Record<string, bigint>][]) await assert.rejects(state(sent, change), JSON.stringify(Object.keys(change)));
});

test("only the run's own slots of the manager are answered locally, and the credit's two only once it is signed", async () => {
  const { credit } = await spending(["0"]);
  const slots = creditSlots(a.address, signer.address);
  const at = (type: string, key: Hex, slot: bigint) => keccak256(encodeAbiParameters([{ type }, { type: "uint256" }], [key, slot]));
  const role = keccak256(toHex("CREDITS_SIGNER_ROLE")), members = at("bytes32", role, 0n);
  const signs = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [signer.address, members]));
  assert.equal(signerSlot(signer.address), signs);
  const own = [at("address", a.address, 5n), at("address", a.address, 6n), signs];
  const hash = creditHash(a.address, credit), once = [at("bytes32", hash, 7n), at("bytes32", hash, 8n)];
  for (const key of own) assert.equal(slots.target(key), manager);
  for (const key of once) assert.equal(slots.target(key), undefined);
  // The contract's own settings are never answered here.
  for (const i of [0n, 1n, 2n, 9n, 10n, 11n, 12n]) assert.equal(slots.target(word(i)), undefined);
  slots.bind(credit);
  for (const key of [...own, ...once]) assert.equal(slots.target(key), manager);
  assert.throws(() => slots.bind(credit));
});

test("the launcher knows every reason that the local Shop gives, and no other", () => {
  const source = readFileSync(new URL("../../../services/catalyst/examples/shop_local.rs", import.meta.url), "utf8");
  const given = [...source.matchAll(/Some\("(the pass [^"]+)"\)/g)].map(m => "stopped: " + m[1]);
  assert.deepEqual(given.sort(), [...creditStops].sort());
});
