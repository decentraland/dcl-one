import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionData, zeroHash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { exactCall, type Terms } from "./amoy-intent.mts";
import { CALLS } from "./asked.mts";
import { digest, header, hex, pins, type Read } from "./stack-cache.mts";
import { creditHash, creditsReads, oneCredit, refusedCredits } from "./stack-credits.mts";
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
