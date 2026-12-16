// Two purchases of one account, the second one opened while the first is on its way: they share the account's MANA
// whatever they go through, and the allowance too when they go through the same contract. Over a chain that changes both
// only when a transaction is mined, as Ethereum does.
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC721_ABI, LEGACY_MARKETPLACE, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { NAME_PRICE_WEI, registrarAbi } from "@shop/names/name";
import { EthereumPurchaseStore } from "./purchase";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, scriptCall, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import type { EthereumPurchase } from "./venue";

const PRICE = NAME_PRICE_WEI;
const NOW = 1_800_000_000_000;
const net = landNetwork(TEST_CHAIN);
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const BOOK = LEGACY_MARKETPLACE[TEST_CHAIN]!.address.toLowerCase();
const CONTROLLER = net.nameController.toLowerCase();
const SELLER = `0x${"b2".repeat(20)}` as const;
const TOKEN = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256)"]);
const ORDER = parseAbi(["function orderByAssetId(address,uint256) view returns (bytes32,address,address,uint256,uint256)"]);

const land = (tokenId: string): EthereumPurchase => ({ kind: "legacy", order: { contractAddress: net.land, tokenId, price: PRICE.toString(), chainId: TEST_CHAIN }, item: { name: `LAND ${tokenId}`, kind: "LAND" } });
const NAME: EthereumPurchase = { kind: "name", name: "juanito", item: { name: "juanito", kind: "NAME" } };

describe("a second purchase while the account's first one is on its way", () => {
  let chain: FakeChain;
  let restore: () => void;
  let balance: bigint;
  let allowances: Map<string, bigint>;
  /** The transactions sent and not mined yet. */
  let waiting: (() => void)[];
  let mined: string[];
  let store: (purchase: EthereumPurchase) => EthereumPurchaseStore;

  beforeEach(() => {
    chain = fakeChain();
    restore = installChain(chain);
    balance = 10n * PRICE;
    allowances = new Map();
    waiting = [];
    mined = [];
    const read = (name: "balanceOf" | "allowance", answer: (data: Hex) => bigint) =>
      chain.calls.set(`${MANA}:${toFunctionSelector(TOKEN.find((f) => f.name === name)!)}`, (call) => encodeFunctionResult({ abi: TOKEN, functionName: name, result: answer(call.data) }));
    read("balanceOf", () => balance);
    read("allowance", (data) => allowances.get((decodeFunctionData({ abi: TOKEN, data }).args as readonly string[])[1]!.toLowerCase()) ?? 0n);
    scriptCall(chain, net.land, ERC721_ABI, "ownerOf", SELLER);
    scriptCall(chain, net.nameRegistrar, registrarAbi, "available", true);
    scriptCall(chain, BOOK, ORDER, "orderByAssetId", [`0x${"0a".repeat(32)}`, SELLER, net.land as Hex, PRICE, 4_000_000_000n]);
    chain.broadcast = (raw) => {
      const tx = parseTransaction(raw);
      const to = tx.to!.toLowerCase();
      const hash = keccak256(raw);
      chain.pendingNonce += 1;
      waiting.push(() => {
        let ok = true;
        if (to === MANA) {
          const [spender, amount] = decodeFunctionData({ abi: TOKEN, data: tx.data! }).args as readonly [string, bigint];
          allowances.set(spender.toLowerCase(), amount);
        } else {
          const allowed = allowances.get(to) ?? 0n;
          ok = allowed >= PRICE && balance >= PRICE;
          if (ok) {
            allowances.set(to, allowed - PRICE);
            balance -= PRICE;
          }
        }
        mined.push(`${to === MANA ? "approve" : "buy"} ${ok ? "ok" : "reverted"}`);
        chain.receipts.set(hash, { status: ok ? 1 : 0, gasUsed: 40_000n, price: 1n, block: chain.block });
        chain.minedNonce += 1n;
      });
      return hash;
    };
    const signer = testSigner();
    const records = memoryRecords();
    const lock = queueLock();
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => NOW, sleep: async () => {}, lock, records, signer: async () => signer, capable: () => true });
    registerBoundSender(provider, (tx, intent, step, live) => send(signer.address, tx, intent, step, live), () => TEST_CHAIN);
    store = (purchase) =>
      new EthereumPurchaseStore(purchase, { chainId: TEST_CHAIN, account: signer.address, provider: () => provider, records, lock, turn: pageTurn(), signedIn: () => true, now: () => NOW, sleep: () => new Promise((r) => setTimeout(r, 1)) });
  });

  afterEach(() => restore());

  const until = async (done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(done()).toBe(true);
  };
  const mine = () => waiting.splice(0).forEach((run) => run());
  /** Confirms what `s` reviews and mines each step as it is sent, but the purchase itself. */
  const confirm = async (s: EthereumPurchaseStore) => {
    const steps = s.snapshot().review!.steps.length;
    void s.confirm();
    for (let i = 1; i < steps; i++) {
      await until(() => waiting.length === 1);
      mine();
    }
    await until(() => waiting.length === 1);
  };

  it("should wait for it when it counts on the same allowance, then ask for its own", async () => {
    const first = store(land("1"));
    await first.refresh();
    await confirm(first);
    const second = store(land("2"));
    await second.refresh();
    expect(second.snapshot()).toMatchObject({ waitsForAnother: { hash: first.snapshot().txUrlHash }, review: null });
    mine();
    await until(() => first.snapshot().send?.kind === "complete");
    await second.refresh();
    expect(second.snapshot()).toMatchObject({ waitsForAnother: null, review: { steps: ["approve", "buy"] } });
    await confirm(second);
    mine();
    await until(() => second.snapshot().send?.kind === "complete");
    expect(mined).toEqual(["approve ok", "buy ok", "approve ok", "buy ok"]);
  });

  it.each([
    ["the same contract", land("2")],
    ["another contract", NAME],
  ])("should wait for it when there is MANA for one, through %s, then say what is left", async (_how, purchase) => {
    balance = PRICE;
    allowances.set(BOOK, 10n * PRICE).set(CONTROLLER, 10n * PRICE);
    const first = store(land("1"));
    await first.refresh();
    await confirm(first);
    const second = store(purchase);
    await second.refresh();
    expect(second.snapshot()).toMatchObject({ waitsForAnother: { hash: first.snapshot().txUrlHash }, review: null });
    await second.confirm();
    expect(waiting).toHaveLength(1);
    mine();
    await until(() => first.snapshot().send?.kind === "complete");
    await second.refresh();
    expect(second.snapshot()).toMatchObject({ waitsForAnother: null, funds: { mana: { needed: PRICE, balance: 0n } } });
    expect(mined).toEqual(["buy ok"]);
  });
});
