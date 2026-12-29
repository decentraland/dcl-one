import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEther, type Hex } from "viem";
import { polygonAmoy, sepolia } from "viem/chains";
import type { ChainClient } from "./funding.mts";
import { ledger, nothingSent } from "./ledger.mts";

const [A, RELAY, OTHER] = [`0x${"aa".repeat(20)}`, `0x${"dd".repeat(20)}`, `0x${"ee".repeat(20)}`] as Hex[] as [Hex, Hex, Hex];
/** A chain whose balances and blocks a test changes. */
const chain = () => {
  const state = { pol: { [A]: parseEther("1"), [RELAY]: parseEther("5") } as Record<string, bigint>, mana: 0n, block: 10n, nonce: 0, sent: [] as { block: bigint; from: Hex; input: string }[] };
  const amoy = {
    chain: polygonAmoy,
    getTransactionCount: async ({ blockTag }: { blockTag: string }) => (blockTag === "pending" ? state.nonce : 0),
    getBalance: async ({ address }: { address: Hex }) => state.pol[address],
    readContract: async () => state.mana,
    // As viem does, which keeps the last block it read for a few seconds.
    getBlockNumber: async ({ cacheTime }: { cacheTime?: number } = {}) => (cacheTime === 0 ? state.block : 10n),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ transactions: state.sent.filter((t) => t.block === blockNumber) }),
  } as unknown as ChainClient;
  return { state, amoy };
};
const accounts = [{ who: "A", address: A }, { who: "The relay", address: RELAY, shared: true }];

describe("the balances around a run that sends nothing", () => {
  it("are the same when nothing moved", async () => {
    const { amoy } = chain();
    const { moved, balances } = await (await ledger(amoy, accounts))();
    assert.deepEqual([moved, balances[0]!.gas], [null, ["1", "1"]]);
  });
  it("tell of a transaction that isn't mined yet, which has moved nothing", async () => {
    const { state, amoy } = chain();
    const after = await ledger(amoy, accounts);
    state.nonce = 1;
    assert.equal((await after()).moved, "A sent a transaction");
  });
  it("tell what a wallet spent, in POL or in MANA", async () => {
    const pol = chain();
    const after = await ledger(pol.amoy, accounts);
    pol.state.pol[A] = parseEther("0.9");
    assert.match((await after()).moved!, /^A went from 1 to 0\.9 POL/);
    const mana = chain();
    const later = await ledger(mana.amoy, accounts);
    mana.state.mana = parseEther("2");
    assert.match((await later()).moved!, /from 0 to 2 MANA/);
  });
  it("are in ETH on Sepolia", async () => {
    const { state, amoy } = chain();
    const after = await ledger({ ...amoy, chain: sepolia } as ChainClient, accounts);
    state.pol[A] = parseEther("0.99999");
    assert.match((await after()).moved!, /^A went from 1 to 0\.99999 ETH/);
  });
  it("don't blame the run for what the relay paid for other people", async () => {
    const { state, amoy } = chain();
    const after = await ledger(amoy, accounts);
    Object.assign(state, { block: 40n, sent: [{ block: 25n, from: RELAY, input: `0x12${OTHER.slice(2)}` }] });
    state.pol[RELAY] = parseEther("4.9");
    const { moved, balances } = await after();
    assert.equal(moved, null);
    assert.match(balances[1]!.note!, /a transaction of other people/);
  });
  it("don't blame it for what other people pay into the relay's account", async () => {
    const { state, amoy } = chain();
    const after = await ledger(amoy, [accounts[1]!]);
    state.mana = parseEther("3");
    state.pol[RELAY] = parseEther("7");
    assert.deepEqual((await after()).moved, null);
  });
  it("do when it paid for one of the run's wallets, or for nothing the blocks show", async () => {
    for (const sent of [[{ block: 11n, from: RELAY, input: `0x12${A.slice(2)}` }], []]) {
      const { state, amoy } = chain();
      const after = await ledger(amoy, accounts);
      Object.assign(state, { block: 12n, sent });
      state.pol[RELAY] = parseEther("4.9");
      assert.match((await after()).moved!, /^The relay went from 5 to 4\.9 POL/);
    }
  });
});

describe("nothingSent", () => {
  const read = (moved: string | null) => async () => ({ balances: [], moved });
  it("is so only when no balance moved and nothing got out of the windows", async () => {
    const moved = async (balance: string | null, leaked: string | null) => (await nothingSent(read(balance), leaked)).moved;
    assert.deepEqual([await moved(null, null), await moved("A paid", null), await moved(null, "A's page tried"), await moved("A paid", "A's page tried")], [null, "A paid", "A's page tried", "A paid; A's page tried"]);
  });
  it("isn't taken for granted when the balances can't be read", async () => {
    assert.match((await nothingSent(() => Promise.reject(new Error("the RPC is down")), null)).moved!, /could not be read after the run: the RPC is down/);
  });
});
