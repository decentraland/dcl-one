import assert from "node:assert/strict";
import { it } from "node:test";
import { parseEther } from "viem";
import { CASES } from "./cases.mts";
import { AMOY, SEPOLIA } from "./places.mts";
import { dialogNamesOwner, checkNewFee, finishEmailPurchase, purchaseBudget } from "./purchase-fee.mts";
import type { Context } from "./scenarios.mts";

it("shares the read-only budget only with the two email purchases", () => {
  for (const s of CASES) {
    const budget = purchaseBudget(s.id, 9n);
    assert.deepEqual(budget, ["UC-25j", "UC-27e"].includes(s.id) ? { purchaseGas: 9n } : {});
    assert.deepEqual(purchaseBudget(s.id, undefined), {});
  }
});

const hash = "0x01";
const transaction = { hash, from: AMOY.mana, blockHash: "0x02", chainId: SEPOLIA.chain.id, gas: 50_000n, maxFeePerGas: 1_000_000_000n };
const receipt = { transactionHash: hash, from: AMOY.mana, blockHash: "0x02", status: "success" };
const read = async () => transaction;
const mined = async () => receipt;
const context = (getTransaction = read, getTransactionReceipt = mined) => ({
  a: { address: AMOY.mana, wallet: { sent: [hash], submissions: 1, lost: 0 } },
  chain: { getTransaction, getTransactionReceipt }, purchaseGas: parseEther("0.00105"),
}) as unknown as Context;
const shown = (max: string) => "about 0.0007 ETH $2.00\nup to " + max + " · you\u00a0have\u00a00.04";
it("compares the new maximum, including the earlier reserved approval, at and just over budget", async () => {
  assert.equal(await checkNewFee(context(), shown("0.001"), 1, false), parseEther("0.001"));
  await assert.rejects(checkNewFee(context(), shown("0.001000000000000001"), 1, false), /budget/);
  await assert.rejects(checkNewFee(context(), shown("0.0009"), 1, true), /second/);
  for (const value of ["", "1.2.3", "-0.1", "1e-4", "0.0010000000000000001", "0.001 up to 0.9"]) {
    await assert.rejects(checkNewFee(context(), shown(value), 1, false), /maximum/);
  }
});
it("refuses a missing or unreadable prior transaction or receipt", async () => {
  const unknown = async (): Promise<never> => { throw new Error("unavailable"); };
  for (const c of [context(unknown), context(read, unknown), context(read, async () => ({ ...receipt, status: "reverted" })),
    context(async () => ({ ...transaction, blockHash: "0x03" })), context(async () => ({ ...transaction, gas: 0n }))])
    await assert.rejects(checkNewFee(c, shown("0.001"), 1, false), /earlier transaction/);
  const extra = context();
  extra.a.wallet.submissions++;
  await assert.rejects(checkNewFee(extra, shown("0.001"), 1, false), /earlier transaction/);
  await assert.rejects(checkNewFee(context(), shown("0.001"), 2, false), /earlier transaction/);
  await assert.rejects(checkNewFee({ ...context(), purchaseGas: undefined }, shown("0.001"), 1, false), /budget/);
});

it("confirms one fee increase after none, or one, of the permissions that the purchase may send", async () => {
  const buys = async (sent: number, permissions: number) => {
    const c = context(async (...[{ hash }]: any) => ({ ...transaction, hash }), async (...[{ hash }]: any) => ({ ...receipt, transactionHash: hash }));
    Object.assign(c.a.wallet, { sent: ["0x01", "0x02", "0x03"].slice(0, sent), submissions: sent });
    let confirmed = 0;
    const part = (more: object = {}): any => ({ or: (other: any) => other, first() { return this; }, isVisible: async () => confirmed > 0, ...more });
    const now = part({ filter: () => now, locator: () => now, innerText: async () => shown("0.0001") });
    const confirm = part({ isEnabled: async () => true, click: async () => void confirmed++ });
    const moved = part({ isVisible: async () => !confirmed, getByRole: () => confirm });
    const page = { getByTestId: () => now, waitForTimeout: async () => {},
      locator: (css: string) => css.includes("fee-moved") ? moved : css.includes("complete") ? part() : part({ isVisible: async () => false }) };
    Object.assign(c.a, { page });
    const notes: string[] = [];
    await finishEmailPurchase(c, { shot: async () => {}, screen: async () => {}, note: (text: string) => void notes.push(text) } as never, 0, permissions);
    return [confirmed, notes.length];
  };
  for (const [sent, permissions] of [[0, 0], [0, 1], [1, 1]] as const) assert.deepEqual(await buys(sent, permissions), [1, 1]);
  for (const [sent, permissions] of [[1, 0], [2, 1]] as const) await assert.rejects(buys(sent, permissions), /unexpected number of transactions/);
});

it("the finished purchase is read only once its dialog offers My items", async () => {
  for (const shown of [true, false]) {
    const asked: unknown[] = [];
    const button = { waitFor: async () => { if (!shown) throw new Error("Timeout"); } };
    const dialog = { filter: () => dialog, getByRole: (role: string, { name }: { name: RegExp }) => (asked.push(role, name.test("My items"), name.test("Continue shopping")), button) };
    const page = { getByTestId: (id: string) => (asked.push(id), {}), getByRole: () => dialog };
    const shots: string[] = [];
    const step = dialogNamesOwner({ a: { page } } as never);
    const run = step.run({ shot: async (what: string) => void shots.push(what) } as never);
    if (shown) await run; else await assert.rejects(run);
    assert.deepEqual(asked, ["ethereum-send", "button", true, false]);
    assert.equal(shots.length, shown ? 1 : 0);
    assert.equal(step.onFailure, "goes on");
  }
});
