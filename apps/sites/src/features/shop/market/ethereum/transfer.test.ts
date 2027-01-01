// A token an email account gives away on Ethereum, over a chain whose owner changes only when a transaction is mined.
import { decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { ERC721_ABI, manaToken } from "@shop/market/lib/contracts";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { ensRegistryAbi, nameRecordOf, registrarAbi } from "@shop/names/name";
import { CHAIN } from "@shop/model/chain";
import { RpcError } from "../lib/rpc";
import { keptPurchase, keptTransfer } from "./persisted";
import { EthereumPurchaseStore, SETTLED_RECENT_MS, UNCONFIRMED_AFTER_MS } from "./purchase";
import { LOST_AFTER_MS, resolveRecords } from "./resolve";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, testSigner, TEST_CHAIN, type ChainCall, type FakeChain } from "./testing";
import { intentPurchaseKey, purchaseKey, venueOf, venueState, type EthereumPurchase } from "./venue";

const NOW = 1_800_000_000_000;
const net = landNetwork(TEST_CHAIN);
const LAND = net.land.toLowerCase();
const ESTATE = net.estate.toLowerCase();
const REGISTRAR = net.nameRegistrar.toLowerCase();
const ENS = `0x${"e5".repeat(20)}`;
const DOMAIN = `0x${"d0".repeat(32)}` as Hex;
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const ANA = `0x${"a7".repeat(20)}`;
const BETO = `0x${"b8".repeat(20)}`;
const SOMEBODY = `0x${"c9".repeat(20)}`;
const FINGERPRINT = `0x${"f0".repeat(32)}` as Hex;
const READS = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function getEstateSize(uint256) view returns (uint256)",
  "function verifyFingerprint(uint256,bytes) view returns (bool)",
]);
type Transfer = Extract<EthereumPurchase, { kind: "transfer" }>;

describe("a transfer on Ethereum", () => {
  let chain: FakeChain;
  let restore: () => void;
  let account: string;
  let records: ReturnType<typeof memoryRecords>;
  let signer: ReturnType<typeof testSigner>;
  let clock: number;
  let owner: string;
  let size: bigint;
  let sameParcels: boolean;
  let code: Map<string, string>;
  let onPolygon: Map<string, string>;
  /** Who controls the NAME's ENS record. */
  let controller: string;
  /** What becomes of what is sent: mined at once, kept by the node, or never got there. */
  let fate: "mined" | "kept" | "lost";
  let status: 0 | 1;
  let raws: Hex[];
  let turn: ReturnType<typeof pageTurn>;

  const transfer = (to: string, over: Partial<Transfer> = {}): Transfer => ({ kind: "transfer", chainId: TEST_CHAIN, contractAddress: LAND, tokenId: "7", to, item: { name: "Parcel", kind: "LAND" }, ...over });
  /** Time passes, and the test gets its turn. */
  const pause = async (ms: number) => {
    clock += ms;
    await new Promise((r) => setTimeout(r, 0));
  };
  const store = (purchase: EthereumPurchase) => {
    const provider = { request: async () => Promise.reject(new Error("plain request")) };
    const lock = queueLock();
    const send = createEthereumSender({ buildChainId: () => TEST_CHAIN, now: () => clock, sleep: async () => {}, lock, records, signer: async () => signer, held: () => true });
    registerBoundSender(provider, (tx, intent, step, live) => send(account, tx, intent, step, live), () => TEST_CHAIN);
    return new EthereumPurchaseStore(purchase, { chainId: TEST_CHAIN, account, provider: () => provider, records, lock, turn, signedIn: () => true, now: () => clock, sleep: pause });
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(done()).toBe(true);
  };
  const sentTo = (raw: Hex) => (decodeFunctionData({ abi: ERC721_ABI, data: parseTransaction(raw).data! }).args as readonly unknown[])[1]!.toString().toLowerCase();
  const isRecord = (raw: Hex) => parseTransaction(raw).data!.startsWith(toFunctionSelector("reclaim(uint256,address)"));
  /** Mines a raw transaction: the token, or its record, goes to who it names. */
  const mine = (raw: Hex) => {
    const tx = parseTransaction(raw);
    if (status === 1 && isRecord(raw)) controller = (decodeFunctionData({ abi: registrarAbi, data: tx.data! }).args![1] as string).toLowerCase();
    else if (status === 1) owner = sentTo(raw);
    chain.receipts.set(keccak256(raw), { status, gasUsed: 130_000n, price: 1n, block: chain.block });
    chain.minedNonce = BigInt(tx.nonce!) + 1n;
    chain.pendingNonce = tx.nonce! + 1;
  };
  /** Sends a transfer the network never gets, long enough ago for it to count as lost. */
  const lose = async (to: string) => {
    fate = "lost";
    const s = store(transfer(to));
    await s.refresh();
    await s.confirm();
    expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
    clock += LOST_AFTER_MS;
    fate = "mined";
    return raws.at(-1)!;
  };

  beforeEach(() => {
    chain = fakeChain();
    signer = testSigner();
    account = signer.address;
    records = memoryRecords();
    clock = NOW;
    owner = account;
    size = 2n;
    sameParcels = true;
    code = new Map();
    controller = account;
    fate = "mined";
    status = 1;
    raws = [];
    turn = pageTurn();
    const answer = (to: string, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector(READS.find((f) => f.name === functionName)!)}`, () => encodeFunctionResult({ abi: READS, functionName, result: result() } as never));
    answer(MANA, "balanceOf", () => 0n);
    for (const contract of [LAND, ESTATE, REGISTRAR]) {
      answer(MANA, "allowance", () => 0n);
      answer(contract, "allowance", () => 0n);
      answer(contract, "ownerOf", () => owner);
    }
    answer(ESTATE, "getEstateSize", () => size);
    answer(ESTATE, "verifyFingerprint", () => sameParcels);
    const reads = (to: string, abi: typeof registrarAbi | typeof ensRegistryAbi, functionName: string, result: (data: Hex) => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { name: string }[]).find((f) => f.name === functionName) as never)}`, ({ data }) => encodeFunctionResult({ abi, functionName, result: result(data) } as never));
    reads(REGISTRAR, registrarAbi, "registry", () => ENS);
    reads(REGISTRAR, registrarAbi, "domainNameHash", () => DOMAIN);
    reads(ENS, ensRegistryAbi, "owner", (data) => ((decodeFunctionData({ abi: ensRegistryAbi, data }).args[0] as Hex) === nameRecordOf(DOMAIN, 9n) ? controller : SOMEBODY));
    onPolygon = new Map();
    chain.code = (address, chainId) => {
      const found = chainId === TEST_CHAIN ? code.get(address.toLowerCase()) : onPolygon.get(address.toLowerCase());
      if (found === "down") throw new RpcError("down", null);
      return found ?? "0x";
    };
    chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? 44_000n : 130_000n);
    chain.broadcast = (raw) => {
      raws.push(raw);
      if (fate === "lost") throw new RpcError("timeout", null);
      if (fate === "mined") mine(raw);
      else chain.pendingNonce += 1;
      return keccak256(raw);
    };
    restore = installChain(chain);
  });

  afterEach(() => restore());

  describe("when the account has the token", () => {
    it("should review who it is for, with its fee and no MANA, and give it in one transaction", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({
        funds: { mana: { needed: 0n } },
        review: { price: 0n, approve: null, steps: ["transfer"], transfer: { to: ANA, contract: false, onPolygon: false, earlier: [], acceptances: 0 }, fee: { likely: 130_000n * 11_000_000_000n, max: 156_000n * 21_000_000_000n } },
      });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred", steps: [{ step: "transfer", state: "confirmed", fee: 130_000n }] }, send: null, busy: false, mustStayOpen: false });
      expect(raws).toHaveLength(1);
      expect(decodeFunctionData({ abi: ERC721_ABI, data: parseTransaction(raws[0]!).data! })).toMatchObject({ functionName: "safeTransferFrom", args: [expect.stringMatching(new RegExp(account, "i")), expect.stringMatching(new RegExp(ANA, "i")), 7n] });
    });

    it("should keep no more than its key in the record, so the token's page doesn't take it for a purchase", async () => {
      fate = "kept";
      const s = store(transfer(ANA));
      await s.refresh();
      void s.confirm();
      await until(() => records.show(account).length === 1);
      const [record] = records.show(account);
      expect(record).toMatchObject({ purchase: `1:transfer:${LAND}:7:${ANA}`, step: "buy", feePerGas: "21000000000", tipPerGas: "1000000000" });
      expect(record).not.toHaveProperty("token");
      const token = { chainId: TEST_CHAIN, contractAddress: LAND, tokenId: "7" };
      expect(keptPurchase(account, token, { name: "Parcel", kind: "LAND" }, records)).toBeNull();
      expect(keptTransfer(account, token, records)).toEqual({ to: ANA, others: [], halfway: false });
    });

    it("should name the same purchase from the page's spelling and from what is confirmed", () => {
      const spelled = transfer(ANA.toUpperCase().replace("0X", "0x"), { contractAddress: LAND.toUpperCase().replace("0X", "0x"), tokenId: "007" });
      const key = purchaseKey(spelled, TEST_CHAIN);
      expect(key).toBe(`1:transfer:${LAND}:7:${ANA}`);
      expect(intentPurchaseKey({ chainId: TEST_CHAIN, venue: venueOf(spelled, account, TEST_CHAIN)! })).toBe(key);
    });

    it("should send what was reviewed, whatever the page calls the token meanwhile", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      s.adopt(transfer(ANA, { item: { name: "Another name", kind: "LAND" } }));
      await s.confirm();
      expect(raws.map(sentTo)).toEqual([ANA]);
    });

    it("should say when a contract lives at the address, and not for an account that borrows code", async () => {
      code.set(ANA, "0x6001");
      code.set(BETO, `0xef0100${"11".repeat(20)}`);
      const contract = store(transfer(ANA));
      await contract.refresh();
      expect(contract.snapshot().review?.transfer?.contract).toBe(true);
      const borrows = store(transfer(BETO));
      await borrows.refresh();
      expect(borrows.snapshot().review?.transfer?.contract).toBe(false);
    });
  });

  it("should say when the address is a contract on Polygon and nothing on Ethereum", async () => {
    const told = async (to = ANA) => {
      const s = store(transfer(to));
      await s.refresh();
      return s.snapshot().review?.transfer?.onPolygon;
    };
    onPolygon.set(ANA, "0x6001");
    expect(await told()).toBe(true);
    // A Safe's owner can have the same address on both.
    code.set(ANA, "0x6001");
    expect(await told()).toBe(false);
    // An account that borrows code there, and a Polygon that doesn't answer.
    onPolygon.set(BETO, `0xef0100${"11".repeat(20)}`);
    expect(await told(BETO)).toBe(false);
    onPolygon.set(BETO, "down");
    expect(await told(BETO)).toBeNull();
    // Unless something is here: then Polygon's answer doesn't matter.
    code.set(BETO, "0x6001");
    expect(await told(BETO)).toBe(false);
    expect(CHAIN.POLYGON).not.toBe(TEST_CHAIN);
  });

  describe("when the call would revert", () => {
    beforeEach(() => {
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
    });

    it("should say that the contract at that address can't receive it, with nothing sent", async () => {
      code.set(ANA, "0x6001");
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "cannot-receive", steps: [] } });
    });

    it("should blame nobody when no contract lives there", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: null, funds: { eth: null } });
    });
  });

  it("should not blame the recipient's contract for a node that doesn't answer", async () => {
    code.set(ANA, "0x6001");
    chain.estimate = () => {
      throw new RpcError("timeout", null);
    };
    const s = store(transfer(ANA));
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ review: null, send: null, funds: { eth: null } });
  });

  it("should not send to a contract that would take more gas than a transfer may", async () => {
    code.set(ANA, "0x6001");
    chain.estimate = () => 500_001n;
    const s = store(transfer(ANA));
    await s.refresh();
    expect(s.snapshot().send).toMatchObject({ cause: "cannot-receive" });
  });

  it.each([
    ["the token's own contract", () => LAND],
    ["the NAMEs", () => REGISTRAR],
    ["MANA", () => MANA],
  ])("should say before any review that %s is one of Decentraland's contracts, and send nothing", async (_, to) => {
    const s = store(transfer(to()));
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "decentraland-contract", steps: [] } });
    expect(await s.confirm()).toBe(false);
    expect(signer.signed).toEqual([]);
    expect(chain.asked).toEqual([]);
  });

  describe("when the token isn't the account's any more", () => {
    it("should say so before anything is sent", async () => {
      owner = SOMEBODY;
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved", steps: [] }, wentTo: null });
    });

    it("should be done when its recipient already has it", async () => {
      owner = ANA;
      const s = store(transfer(ANA));
      expect(await venueState(venueOf(transfer(ANA), account, TEST_CHAIN)!, account, TEST_CHAIN, chain.block, async () => {})).toEqual({ kind: "over" });
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred", steps: [] }, send: null });
    });

    it("should refuse it between the review and the signature", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      owner = SOMEBODY;
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, wentTo: null, stillOut: [], stillHeld: null });
      expect(signer.signed).toEqual([]);
    });

    it("should be done when the recipient got it between the review and the signature", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      owner = ANA;
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred", steps: [] }, send: null, busy: false, mustStayOpen: false });
      expect(signer.signed).toEqual([]);
    });
  });

  describe("when it is an Estate", () => {
    const estate = (over: Partial<Transfer> = {}) => transfer(ANA, { contractAddress: ESTATE, tokenId: "3", fingerprint: FINGERPRINT, item: { name: "Estate", kind: "Estate" }, ...over });

    it("should give the one with the parcels on screen", async () => {
      const s = store(estate());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(owner).toBe(ANA);
    });

    it("should say that it has no parcels, and not that it can't be received", async () => {
      size = 0n;
      code.set(ANA, "0x6001");
      const s = store(estate());
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ cause: "estate-empty" });
    });

    it("should refuse one whose parcels changed, at the review and after it", async () => {
      const s = store(estate());
      await s.refresh();
      sameParcels = false;
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", cause: "estate-changed" });
      expect(signer.signed).toEqual([]);
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ cause: "estate-changed" });
    });

    it("should drop the signature when its parcels change while the wallet signs", async () => {
      const s = store(estate());
      await s.refresh();
      const sign = signer.signTransaction;
      signer.signTransaction = async (tx, guard) => {
        sameParcels = false;
        return sign(tx, guard);
      };
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "estate-changed" });
      expect(signer.signed).toHaveLength(1);
      expect(raws).toEqual([]);
      expect(records.show(account)).toEqual([]);
      expect(owner).toBe(account);
    });

    it("should make no review without its fingerprint", async () => {
      const s = store(estate({ fingerprint: undefined }));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: null });
    });

    it("should still say that it arrived when it is only followed from its records", async () => {
      const s = store(estate());
      await s.refresh();
      await s.confirm();
      const again = store(estate({ fingerprint: undefined }));
      again.start();
      await until(() => again.snapshot().done !== null);
      expect(again.snapshot()).toMatchObject({ done: { kind: "transferred", steps: [{ step: "transfer", state: "confirmed", fee: 130_000n }] } });
      // Its owner read now is somebody else: it is gone for sure.
      expect(again.snapshot().done).not.toHaveProperty("unverified");
    });
  });

  describe("when it was already sent", () => {
    it("should say that it was turned down, with its fee", async () => {
      status = 0;
      const s = store(transfer(ANA));
      await s.refresh();
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed", fee: 130_000n }] });
      // Only a NAME's is left halfway.
      expect(s.snapshot()).toMatchObject({ stillHeld: null, stillGiven: null, halfway: false });
    });

    it("should follow it after a reload, and never send it again beside it", async () => {
      fate = "kept";
      const first = store(transfer(ANA));
      await first.refresh();
      void first.confirm();
      await until(() => raws.length === 1);
      first.end();
      const again = store(transfer(ANA));
      again.start();
      await until(() => again.snapshot().send !== null);
      expect(again.snapshot().send).toMatchObject({ kind: "sending" });
      mine(raws[0]!);
      await until(() => again.snapshot().done !== null);
      expect(again.snapshot().done).toMatchObject({ kind: "transferred" });
      expect(raws).toHaveLength(1);
    });

    it("should follow it after a reload when a read is asked for while its records are read, never putting a review over it", async () => {
      fate = "kept";
      const first = store(transfer(ANA));
      await first.refresh();
      void first.confirm();
      await until(() => raws.length === 1);
      const hash = first.snapshot().send?.kind === "sending" ? first.snapshot().txUrlHash : null;
      first.end();
      const again = store(transfer(ANA));
      again.start();
      // An order of ETH that ends meanwhile reads the funds again: it waits for the records, and is their read.
      const asked = again.refresh();
      expect(await asked).toBe(false);
      expect(again.snapshot()).toMatchObject({ send: { kind: "sending" }, review: null, txUrlHash: hash });
      mine(raws[0]!);
      await until(() => again.snapshot().done !== null);
      expect(again.snapshot().done).toMatchObject({ kind: "transferred" });
      expect(raws).toHaveLength(1);
    });

    it("should review it once when a read is asked for while it starts with nothing to follow", async () => {
      const s = store(transfer(ANA));
      s.start();
      expect(await s.refresh()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: null, done: null });
      expect(s.snapshot().review).not.toBeNull();
    });

    it("should still be done once its recipient passed it on", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      await s.confirm();
      owner = SOMEBODY;
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred" }, send: null });
      clock += SETTLED_RECENT_MS;
      expect(await s.refresh()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { cause: "moved" }, wentTo: null });
    });

    it("should review it again once the token came back", async () => {
      const first = store(transfer(ANA));
      await first.refresh();
      await first.confirm();
      owner = account;
      const again = store(transfer(ANA));
      again.start();
      await until(() => again.snapshot().review !== null);
      expect(again.snapshot().done).toBeNull();
    });

    it("should say after a reload that it went through, unverified, when who holds the token now can't be read", async () => {
      const first = store(transfer(ANA));
      await first.refresh();
      await first.confirm();
      // Seen to go through: it is gone for sure.
      expect(first.snapshot().done).toMatchObject({ kind: "transferred" });
      expect(first.snapshot().done).not.toHaveProperty("unverified");
      // It came back since, and its owner can't be read after the reload.
      owner = account;
      chain.calls.set(`${LAND}:${toFunctionSelector(READS.find((f) => f.name === "ownerOf")!)}`, () => {
        throw new RpcError("down", null);
      });
      const again = store(transfer(ANA));
      again.start();
      await until(() => again.snapshot().done !== null);
      expect(again.snapshot().done).toMatchObject({ kind: "transferred", unverified: true });
    });

    it("should make a transfer to somebody else wait for it", async () => {
      fate = "kept";
      const first = store(transfer(ANA));
      await first.refresh();
      void first.confirm();
      await until(() => raws.length === 1);
      const second = store(transfer(BETO));
      await second.refresh();
      expect(second.snapshot()).toMatchObject({ review: null, waitsForAnother: { hash: keccak256(raws[0]!), earlierTransfer: true } });
    });
  });

  describe("when an earlier transfer to somebody else waits above a step the network lost", () => {
    const CANCEL = `0x${"ca".repeat(32)}` as Hex;
    const EARLIER = `0x${"e5".repeat(32)}` as Hex;
    const ofName = (to: string) => transfer(to, { contractAddress: REGISTRAR, tokenId: "9", item: { name: "pepin.dcl.eth", kind: "NAME" } });
    const old = () => clock - LOST_AFTER_MS;
    /** An offer's cancel at 4 that the node lost, and the earlier transfer's step at 5, which it still has. */
    const stuck = (earlier: Transfer) => {
      records.write(account, [
        ...records.read(account),
        { purchase: `${TEST_CHAIN}:cancel:${MANA}:${CANCEL}`, step: "buy", attempt: "cancel", hash: CANCEL, nonce: 4, maxFee: "1", sentAt: old() },
        { purchase: purchaseKey(earlier, TEST_CHAIN), step: "buy", attempt: "earlier", hash: EARLIER, nonce: 5, maxFee: "1", sentAt: old() },
      ]);
      chain.known.add(EARLIER);
    };

    it.each([
      ["NAME", ofName, ["record", "transfer"]],
      ["LAND", (to: string) => transfer(to), ["transfer"]],
    ])("should hold a %s for somebody else until the earlier one is settled, and sign nothing", async (kind, of, steps) => {
      if (kind === "NAME") {
        // Its record already went to the earlier recipient.
        records.write(account, [{ purchase: purchaseKey(of(BETO), TEST_CHAIN), step: "approve", attempt: "earlier", hash: `0x${"e4".repeat(32)}`, nonce: 3, maxFee: "1", sentAt: old(), outcome: "success", block: "99", settledAt: old() }]);
        controller = BETO;
      }
      const s = store(of(ANA));
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(steps);
      // From another tab, after the review.
      stuck(of(BETO));
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().waitsForAnother).toEqual({ hash: EARLIER, earlierTransfer: true });
      expect(signer.signed).toEqual([]);
      const again = store(of(ANA));
      await again.refresh();
      expect(again.snapshot()).toMatchObject({ review: null, waitsForAnother: { hash: EARLIER, earlierTransfer: true } });
      // The cancel is sent again and goes through, and the earlier transfer is mined right after it.
      chain.receipts.set(CANCEL, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      chain.receipts.set(EARLIER, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 6n;
      chain.pendingNonce = 6;
      owner = BETO;
      const after = store(of(ANA));
      await after.refresh();
      expect(after.snapshot()).toMatchObject({ waitsForAnother: null, send: { cause: "moved" }, wentTo: BETO });
      expect(raws).toEqual([]);
    });
  });

  describe("when an acceptance of an offer on the same token is on its way", () => {
    const ACCEPT = `0x${"ac".repeat(32)}` as Hex;
    const accepting = `${TEST_CHAIN}:action:acceptOffer:0x${"7a".repeat(20)}:${LAND}:7:0x${"01".repeat(32)}`;

    it("should wait for it, and once it went through say the token isn't the account's, with no review again", async () => {
      records.write(account, [{ purchase: accepting, step: "buy", attempt: "accept", hash: ACCEPT, nonce: 4, maxFee: "1", sentAt: clock }]);
      chain.known.add(ACCEPT);
      chain.pendingNonce = 5;
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, waitsForAnother: { hash: ACCEPT, earlierTransfer: false } });
      // The acceptance goes through: the buyer has the token. The dialog's "Check again" reads it all again.
      chain.receipts.set(ACCEPT, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
      chain.minedNonce = 5n;
      owner = SOMEBODY;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, waitsForAnother: null, send: { kind: "failed", reason: "rejected", cause: "moved" } });
      expect(signer.signed).toEqual([]);
      expect(raws).toEqual([]);
    });
  });

  describe("when its fee is read again at the send", () => {
    const GWEI = 1_000_000_000n;
    const estimates = () => chain.asked.filter((m) => m === "eth_estimateGas").length;
    /** A transfer of this token to somebody else, sent from another tab at nonce 4, which the network lost. */
    const lostElsewhere = (tip: bigint, fee = 21n * GWEI, to = BETO) =>
      records.write(account, [
        ...records.read(account),
        { purchase: purchaseKey(transfer(to), TEST_CHAIN), step: "buy", attempt: `elsewhere-${to}`, hash: keccak256(`0x${to.slice(2)}${tip.toString(16)}`), nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, feePerGas: fee.toString(), tipPerGas: tip.toString() },
      ]);

    it("should estimate nothing more for a send that isn't refused", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      const before = estimates();
      expect(await s.confirm()).toBe(true);
      // The sender's own, and no other.
      expect(estimates() - before).toBe(1);
    });

    it("should offer the new gas when the recipient takes more at the send, within what a transfer may take", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      chain.estimate = () => 300_000n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "transfer", state: "waiting" }], fee: { max: 360_000n * 21n * GWEI } });
      expect(signer.signed).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!).gas).toBe(360_000n);
      expect(owner).toBe(ANA);
    });

    it("should say that the address can't receive it when it takes more than a transfer may at the send", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      chain.estimate = () => 600_000n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "cannot-receive" });
      expect(signer.signed).toEqual([]);
    });

    it("should offer the new gas when a NAME's record step takes more at the send", async () => {
      const name = transfer(ANA, { contractAddress: REGISTRAR, tokenId: "9", item: { name: "pepin.dcl.eth", kind: "NAME" } });
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? 44_000n : 130_000n);
      const s = store(name);
      await s.refresh();
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? 60_000n : 130_000n);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }] });
      expect(signer.signed).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws[0]!).gas).toBe(72_000n);
      expect([controller, owner]).toEqual([ANA, ANA]);
    });

    it.each([
      ["a new fee", 300_000n, null],
      ["that the address can't receive it", 600_000n, "cannot-receive"],
    ] as const)("should say %s when a NAME's own transfer takes more at its record step's send", async (_, estimate, cause) => {
      const name = transfer(ANA, { contractAddress: REGISTRAR, tokenId: "9", item: { name: "pepin.dcl.eth", kind: "NAME" } });
      const reclaim = toFunctionSelector("reclaim(uint256,address)");
      chain.estimate = ({ data }) => (data.startsWith(reclaim) ? 44_000n : 130_000n);
      const s = store(name);
      await s.refresh();
      // The NAME takes more now; its record step doesn't.
      chain.estimate = ({ data }) => (data.startsWith(reclaim) ? 44_000n : estimate);
      expect(await s.confirm()).toBe(false);
      expect(signer.signed).toEqual([]);
      if (cause) {
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause });
        return;
      }
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }], fee: { max: (52_800n + 360_000n) * 21n * GWEI } });
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!).gas).toBe(360_000n);
      expect([controller, owner]).toEqual([ANA, ANA]);
    });

    it("should keep a new fee the ETH is short for while it can't be read again, and review the transfer at the fee now once it is", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      chain.estimate = () => 300_000n;
      chain.ethBalance = 360_000n * 21n * GWEI - 1n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", fee: { max: 360_000n * 21n * GWEI }, ethBalance: 360_000n * 21n * GWEI - 1n });
      // Back from Buy ETH, the node doesn't answer the read: the new fee stays, with no balance to check it against.
      chain.estimate = () => {
        throw new RpcError("timeout", null);
      };
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "fee-moved" }, review: null, funds: { eth: null } });
      // Read again, the balance is known and enough: a new review at the fee now takes its place, and the transfer goes.
      chain.estimate = () => 300_000n;
      chain.ethBalance = 10n ** 18n;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, review: { steps: ["transfer"], fee: { max: 360_000n * 21n * GWEI } } });
      expect(signer.signed).toEqual([]);
      expect(await s.confirm()).toBe(true);
      expect(owner).toBe(ANA);
    });

    it("should offer more than a transfer lost since the review, at its nonce", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      lostElsewhere(2n * GWEI);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      expect(signer.signed).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!)).toMatchObject({ nonce: 4, maxPriorityFeePerGas: 2_250_000_000n, maxFeePerGas: 23_625_000_000n });
    });

    it("should offer more than an offer's acceptance lost at its nonce", async () => {
      records.write(account, [{ purchase: `${TEST_CHAIN}:action:acceptOffer:0x${"d1".repeat(20)}:${LAND.toLowerCase()}:7:0x${"ab".repeat(32)}`, step: "buy", attempt: "a0", hash: `0x${"cd".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, feePerGas: (21n * GWEI).toString(), tipPerGas: (2n * GWEI).toString() }]);
      const s = store(transfer(ANA));
      await s.refresh();
      // It names who earlier transfers were for: an acceptance was for nobody it could name.
      expect(s.snapshot().review).toMatchObject({ transfer: { earlier: [] } });
      expect(await s.confirm()).toBe(true);
      expect(parseTransaction(raws.at(-1)!)).toMatchObject({ nonce: 4, maxPriorityFeePerGas: 2_250_000_000n });
    });

    it("should say that there are too many lost tries to outbid, at the review or once they are there", async () => {
      lostElsewhere(5_500_000_000n);
      const early = store(transfer(ANA));
      await early.refresh();
      expect(early.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "too-many-tries", steps: [] } });
      records.write(account, []);
      const s = store(transfer(ANA));
      await s.refresh();
      expect(s.snapshot().review).not.toBeNull();
      lostElsewhere(5_500_000_000n, 21n * GWEI, SOMEBODY);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "too-many-tries" });
      expect(signer.signed).toEqual([]);
    });

    it.each([
      // Its tip past the confirmed one, its most per gas within it.
      ["the tip", 2n * GWEI, 10n * GWEI, { maxPriorityFeePerGas: 2_250_000_000n, maxFeePerGas: 22_250_000_000n }],
      // Its most per gas past the confirmed one, its tip within it.
      ["the most per gas", GWEI / 2n, 25n * GWEI, { maxPriorityFeePerGas: GWEI, maxFeePerGas: 28_125_000_000n }],
    ])("should offer more when only %s of a transfer lost since the review is past what was confirmed", async (_, tip, fee, signed) => {
      const s = store(transfer(ANA));
      await s.refresh();
      lostElsewhere(tip, fee);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      expect(signer.signed).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!)).toMatchObject({ nonce: 4, ...signed });
    });

    it.each([
      ["a new fee", GWEI],
      ["too many lost tries", 5_500_000_000n],
    ])("should wait for a transfer to somebody else still on its way since the review, not say %s", async (_, tip) => {
      const s = store(transfer(ANA));
      await s.refresh();
      // From another tab, after the review: the node has it at 4, and 5 is next.
      lostElsewhere(tip);
      const [elsewhere] = records.read(account);
      records.write(account, [{ ...elsewhere!, sentAt: clock }]);
      chain.known.add(elsewhere!.hash);
      chain.pendingNonce = 5;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: elsewhere!.hash, earlierTransfer: true }, send: { kind: "failed", reason: "rejected" } });
      expect(s.snapshot().send).not.toHaveProperty("cause", "too-many-tries");
      expect(signer.signed).toEqual([]);
    });

    it("should say it went through, waiting for nothing, when the sender holds it behind an acceptance and the token is with its recipient", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      // An acceptance of an offer on the token, from another tab, which the node has. It turns up as the page reads the fee,
      // past its own look, so the sender is the one that holds this behind it; the token reaches ANA while it reads the step.
      const accepting = { purchase: `${TEST_CHAIN}:action:acceptOffer:0x${"7a".repeat(20)}:${LAND}:7:0x${"01".repeat(32)}`, step: "buy" as const, attempt: "accept", hash: `0x${"ac".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock };
      const { baseFee } = chain;
      Object.defineProperty(chain, "baseFee", {
        get: () => {
          records.write(account, [accepting]);
          chain.known.add(accepting.hash);
          chain.pendingNonce = 5;
          return baseFee;
        },
      });
      const estimate = vi.fn(() => ((owner = ANA), 130_000n));
      chain.estimate = estimate;
      await s.confirm();
      expect(estimate).toHaveBeenCalled();
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred" }, send: null, waitsForAnother: null });
      expect(signer.signed).toEqual([]);
    });

    it("should say it went through, waiting for nothing, when the token is with its recipient once another transfer holds it", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      // Since the review: a transfer to somebody else from another tab, which the node has, and the token is with ANA.
      const elsewhere = { purchase: purchaseKey(transfer(BETO), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b5".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(account, [elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = 5;
      owner = ANA;
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred" }, send: null, waitsForAnother: null });
      expect(signer.signed).toEqual([]);
    });

    it("should wait for another transfer that turns up while the send is refused for its fee", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      const elsewhere = { purchase: purchaseKey(transfer(BETO), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b6".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock };
      // The recipient takes more at the send, which refuses it for its fee; meanwhile another tab sends a transfer to somebody else.
      chain.estimate = () => {
        if (!records.read(account).some((r) => r.hash === elsewhere.hash)) {
          records.write(account, [...records.read(account), elsewhere]);
          chain.known.add(elsewhere.hash);
          chain.pendingNonce = 5;
        }
        return 300_000n;
      };
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: elsewhere.hash, earlierTransfer: true }, send: { kind: "failed", reason: "rejected" } });
      expect(signer.signed).toEqual([]);
    });

    it("should say who an earlier transfer took it to, waiting for nothing, when it went through while this one waited for it", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      // Since the review: a transfer to BETO from another tab, which the node has, and which BETO already holds by the time
      // this one reads where the token went (its receipt not yet read here).
      const elsewhere = { purchase: purchaseKey(transfer(BETO), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b7".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(account, [elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = 5;
      owner = BETO;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ wentTo: BETO, waitsForAnother: null, send: { kind: "failed", reason: "rejected" } });
      // Nothing is waited for once it is known where it went: no other transaction is said to go first.
      expect(s.snapshot().send).not.toHaveProperty("cause");
      expect(signer.signed).toEqual([]);
    });

    it("should not take its own transfer, sent from another tab at a lost one's nonce, for another one to wait for", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      // A transfer to somebody else, lost at 4 with no fee kept; then another tab sends this same transfer at 4.
      const elsewhere = { purchase: purchaseKey(transfer(BETO), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b4".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS };
      const own = { purchase: purchaseKey(transfer(ANA), TEST_CHAIN), step: "buy" as const, attempt: "tab-2", hash: `0x${"a4".repeat(32)}` as Hex, nonce: 4, maxFee: "1", sentAt: clock };
      records.write(account, [elsewhere, own]);
      expect(await s.confirm()).toBe(false);
      // The records follow it, as the sender's `pending` leaves them to.
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, send: { kind: "sending", steps: [{ step: "transfer", state: "sent" }] }, txUrlHash: own.hash });
      expect(signer.signed).toEqual([]);
    });

    it("should say that there are too many lost tries when a NAME's record step is next", async () => {
      const name = (to: string) => transfer(to, { contractAddress: REGISTRAR, tokenId: "9", item: { name: "pepin.dcl.eth", kind: "NAME" } });
      const s = store(name(ANA));
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["record", "transfer"]);
      records.write(account, [
        { purchase: purchaseKey(name(BETO), TEST_CHAIN), step: "approve", attempt: "elsewhere", hash: `0x${"e7".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, feePerGas: (21n * GWEI).toString(), tipPerGas: "5500000000" },
      ]);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "too-many-tries", steps: [{ step: "record", state: "waiting" }, { step: "transfer", state: "waiting" }] });
      expect(signer.signed).toEqual([]);
    });

    it.each([
      [500_000n, null],
      [500_001n, "cannot-receive"],
    ] as const)("should review a recipient estimated at %s gas only within what a transfer may take", async (estimate, cause) => {
      chain.estimate = () => estimate;
      const s = store(transfer(ANA));
      await s.refresh();
      if (cause) expect(s.snapshot()).toMatchObject({ review: null, send: { cause } });
      else expect(s.snapshot().review?.fee.max).toBe(500_000n * 21n * GWEI);
    });

    it("should still offer the tip a transfer may at most take", async () => {
      const s = store(transfer(ANA));
      await s.refresh();
      // An eighth more than this is six gwei exactly.
      lostElsewhere(5_333_333_333n);
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!).maxPriorityFeePerGas).toBe(6n * GWEI);
    });
  });

  describe("when an offer it accepted on the token was lost", () => {
    const lostAcceptance = (offer: string, nonce = 4) => ({
      purchase: `${TEST_CHAIN}:action:acceptOffer:0x${"7a".repeat(20)}:${LAND}:7:0x${offer.repeat(32)}`,
      step: "buy" as const,
      attempt: `accept-${offer}`,
      hash: `0x${offer.repeat(32)}` as Hex,
      nonce,
      maxFee: "1",
      sentAt: clock - LOST_AFTER_MS,
    });

    it("should count it in the review of a transfer that takes its place", async () => {
      records.write(account, [lostAcceptance("01")]);
      const s = store(transfer(BETO));
      await s.refresh();
      expect(s.snapshot().review?.transfer).toMatchObject({ earlier: [], acceptances: 1 });
    });

    it("should count it beside a transfer to somebody else that was lost too", async () => {
      const lost = parseTransaction(await lose(ANA));
      records.write(account, [...records.read(account), lostAcceptance("02", lost.nonce)]);
      const s = store(transfer(BETO));
      await s.refresh();
      expect(s.snapshot().review?.transfer).toMatchObject({ earlier: [ANA], acceptances: 1 });
    });
  });

  describe("when the network lost it and it is sent to somebody else", () => {
    it("should name who it was for, and take its place with an eighth more on both fees", async () => {
      const lost = parseTransaction(await lose(ANA));
      const s = store(transfer(BETO));
      await s.refresh();
      expect(s.snapshot().review?.transfer).toEqual({ to: BETO, contract: false, onPolygon: false, earlier: [ANA], acceptances: 0 });
      expect(await s.confirm()).toBe(true);
      const sent = parseTransaction(raws.at(-1)!);
      expect(sent.nonce).toBe(lost.nonce);
      expect(sent.maxFeePerGas! * 8n).toBeGreaterThanOrEqual(lost.maxFeePerGas! * 9n);
      expect(sent.maxPriorityFeePerGas! * 8n).toBeGreaterThanOrEqual(lost.maxPriorityFeePerGas! * 9n);
      expect(owner).toBe(BETO);
    });

    it("should offer more than the lost one though Ethereum is cheaper now", async () => {
      const lost = parseTransaction(await lose(ANA));
      chain.baseFee = 1_000_000_000n;
      chain.tip = 1n;
      const s = store(transfer(BETO));
      await s.refresh();
      await s.confirm();
      expect(parseTransaction(raws.at(-1)!)).toMatchObject({ maxFeePerGas: (lost.maxFeePerGas! * 9n) / 8n, maxPriorityFeePerGas: (lost.maxPriorityFeePerGas! * 9n) / 8n });
    });

    it("should say who got it when the lost one is the one that arrives", async () => {
      const lost = await lose(ANA);
      fate = "kept";
      const s = store(transfer(BETO));
      await s.refresh();
      const confirmed = s.confirm();
      await until(() => raws.length === 2);
      mine(lost);
      expect(await confirmed).toBe(false);
      expect(owner).toBe(ANA);
      expect(s.snapshot()).toMatchObject({ done: null, send: { kind: "failed", reason: "dropped" }, wentTo: ANA });
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, wentTo: ANA });
    });

    it("should keep saying who got it while the failed try is read again, until the read answers", async () => {
      const lost = await lose(ANA);
      fate = "kept";
      const s = store(transfer(BETO));
      await s.refresh();
      const confirmed = s.confirm();
      await until(() => raws.length === 2);
      mine(lost);
      expect(await confirmed).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "dropped" }, wentTo: ANA });
      // Opened again, or Check again: until the read answers, the token is still said to be with ANA.
      const reading = s.refresh();
      expect(s.snapshot()).toMatchObject({ busy: true, send: { kind: "failed", reason: "dropped" }, wentTo: ANA });
      await reading;
      expect(s.snapshot()).toMatchObject({ busy: false, send: { kind: "failed", reason: "rejected", cause: "moved" }, wentTo: ANA });
    });

    it("should say who got it when the lost one arrived before the review, or after it", async () => {
      const lost = await lose(ANA);
      const s = store(transfer(BETO));
      await s.refresh();
      mine(lost);
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, wentTo: ANA });
      expect(raws).toHaveLength(1);
      const later = store(transfer(BETO));
      await later.refresh();
      expect(later.snapshot()).toMatchObject({ send: { cause: "moved" }, wentTo: ANA });
      const toAna = store(transfer(ANA));
      expect(await toAna.refresh()).toBe(true);
    });

    it("should open the page's dialog on the newest, and name the others", async () => {
      const token = { chainId: TEST_CHAIN, contractAddress: LAND, tokenId: "7" };
      await lose(ANA);
      await lose(BETO);
      await lose(SOMEBODY);
      expect(keptTransfer(account, token, records)).toEqual({ to: SOMEBODY, others: [BETO, ANA], halfway: false });
      expect(keptTransfer(account, { ...token, tokenId: "8" }, records)).toBeNull();
      const s = store(transfer(`0x${"da".repeat(20)}`));
      await s.refresh();
      expect(s.snapshot().review?.transfer?.earlier).toEqual([SOMEBODY, BETO, ANA]);
    });

    it("should try again to the same recipient at the same nonce", async () => {
      const lost = parseTransaction(await lose(ANA));
      const s = store(transfer(ANA));
      s.start();
      await until(() => s.snapshot().replaceable);
      await s.refresh();
      expect(s.snapshot().review?.transfer).toMatchObject({ to: ANA, earlier: [] });
      expect(await s.confirm()).toBe(true);
      expect(parseTransaction(raws.at(-1)!).nonce).toBe(lost.nonce);
    });

    it("should be done when the lost one arrives while the same is tried again", async () => {
      const lost = await lose(ANA);
      const s = store(transfer(ANA));
      s.start();
      await until(() => s.snapshot().replaceable);
      await s.refresh();
      mine(lost);
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot().done).toMatchObject({ kind: "transferred" });
      expect(raws).toHaveLength(1);
    });

    it("should be done when the lost one arrived and its recipient passed it on before another look", async () => {
      const lost = await lose(ANA);
      const s = store(transfer(ANA));
      s.start();
      await until(() => s.snapshot().replaceable);
      mine(lost);
      owner = SOMEBODY;
      expect(await s.refresh()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred" }, send: null });
      const second = store(transfer(BETO));
      await second.refresh();
      expect(second.snapshot()).toMatchObject({ send: { cause: "moved" }, wentTo: ANA, stillOut: [] });
    });

    it.each([
      ["the same recipient", ANA],
      ["somebody else", BETO],
    ])("should say that the lost one can still arrive when a new try to %s stops before it is sent", async (_, to) => {
      await lose(ANA);
      const s = store(transfer(to));
      s.start();
      await until(() => s.snapshot().replaceable || s.snapshot().review !== null);
      await s.refresh();
      expect(s.snapshot().stillOut).toEqual([]);
      signer.signTransaction = async () => Promise.reject(new Error("the wallet didn't load"));
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, wentTo: null, stillOut: [ANA] });
      expect(raws).toHaveLength(1);
    });

    it("should say it too when there is nothing to review, or the fee went up", async () => {
      await lose(ANA);
      code.set(BETO, "0x6001");
      const estimate = chain.estimate;
      chain.estimate = () => {
        throw new RpcError("execution reverted", 3);
      };
      const s = store(transfer(BETO));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { cause: "cannot-receive" }, stillOut: [ANA] });
      chain.estimate = estimate;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, stillOut: [] });
      chain.baseFee = 90_000_000_000n;
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "fee-moved" }, stillOut: [ANA] });
    });

    it("should keep saying that the lost one can still arrive when the failed try is read again and the node doesn't answer", async () => {
      await lose(ANA);
      const s = store(transfer(BETO));
      await s.refresh();
      signer.signTransaction = async () => Promise.reject(new Error("the wallet didn't load"));
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, stillOut: [ANA] });
      chain.estimate = () => {
        throw new RpcError("timeout", null);
      };
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected" }, stillOut: [ANA] });
    });

    it("should name who the one still out is for as the read answers, not as it last said, when that is somebody else at the same count", async () => {
      await lose(ANA);
      const s = store(transfer(BETO));
      await s.refresh();
      signer.signTransaction = async () => Promise.reject(new Error("the wallet didn't load"));
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, stillOut: [ANA] });
      // Another tab's records now name somebody else for the transfer still out: still one, as before.
      const toAna = purchaseKey(transfer(ANA), TEST_CHAIN);
      records.write(account, records.read(account).map((r) => (r.purchase === toAna ? { ...r, purchase: purchaseKey(transfer(SOMEBODY), TEST_CHAIN) } : r)));
      chain.estimate = () => {
        throw new RpcError("timeout", null);
      };
      const reading = s.refresh();
      expect(s.snapshot()).toMatchObject({ busy: true, stillOut: [ANA] });
      await reading;
      expect(s.snapshot()).toMatchObject({ busy: false, send: { kind: "failed", reason: "rejected" }, stillOut: [SOMEBODY] });
    });

    it("should keep saying it when the failed try is read again and waits for another send", async () => {
      await lose(ANA);
      const s = store(transfer(BETO));
      await s.refresh();
      signer.signTransaction = async () => Promise.reject(new Error("the wallet didn't load"));
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, stillOut: [ANA] });
      // Another tab sends another token of the account's, which the node has.
      const nonce = chain.pendingNonce;
      const elsewhere = { purchase: purchaseKey(transfer(BETO, { tokenId: "8" }), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b7".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: expect.any(String) }, send: { kind: "failed", reason: "rejected" }, stillOut: [ANA] });
    });

    it("should keep the other send and what can still go while the failed try is read again, and drop the wait once a read finds none", async () => {
      await lose(ANA);
      const s = store(transfer(BETO));
      await s.refresh();
      signer.signTransaction = async () => Promise.reject(new Error("the wallet didn't load"));
      await s.confirm();
      const nonce = chain.pendingNonce;
      const elsewhere = { purchase: purchaseKey(transfer(BETO, { tokenId: "8" }), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b7".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: expect.any(String) }, stillOut: [ANA] });
      const wait = s.snapshot().waitsForAnother;
      // Check again: the wait, its hash and what can still go stay on screen while it reads.
      const reading = s.refresh();
      expect(s.snapshot()).toMatchObject({ busy: true, send: { kind: "failed" }, waitsForAnother: wait, stillOut: [ANA] });
      // The other send was mined meanwhile: the read finds nothing to wait for.
      chain.receipts.set(elsewhere.hash, { status: 1, gasUsed: 21_000n, price: 1n, block: chain.block });
      chain.minedNonce = BigInt(nonce) + 1n;
      await reading;
      expect(s.snapshot()).toMatchObject({ busy: false, waitsForAnother: null });
    });

    it("should read again from nothing known when no failure or new fee is on screen", async () => {
      const s = store(transfer(BETO));
      await s.refresh();
      // Another tab's send goes first: the dialog says so, with nothing sent from here.
      const nonce = chain.pendingNonce;
      const elsewhere = { purchase: purchaseKey(transfer(BETO, { tokenId: "8" }), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b7".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, waitsForAnother: { hash: elsewhere.hash } });
      const reading = s.refresh();
      expect(s.snapshot()).toMatchObject({ busy: true, waitsForAnother: null, stillOut: [] });
      await reading;
      expect(s.snapshot()).toMatchObject({ busy: false, waitsForAnother: { hash: elsewhere.hash } });
    });

    it("should open on no transfer once the newest was dismissed", async () => {
      await lose(ANA);
      const s = store(transfer(ANA));
      s.start();
      await until(() => s.snapshot().replaceable);
      await s.dismiss();
      expect(keptTransfer(account, { chainId: TEST_CHAIN, contractAddress: LAND, tokenId: "7" }, records)).toBeNull();
    });
  });

  it("should not say how a transfer ended while the network may still be getting it", async () => {
    fate = "kept";
    const s = store(transfer(ANA));
    await s.refresh();
    await s.confirm();
    expect(s.snapshot().send).toMatchObject({ kind: "unconfirmed" });
    expect(clock - NOW).toBeGreaterThanOrEqual(UNCONFIRMED_AFTER_MS);
    expect(s.snapshot().replaceable).toBe(false);
  });

  describe("when it is a NAME", () => {
    const name = (to = ANA) => transfer(to, { contractAddress: REGISTRAR, tokenId: "9", item: { name: "pepin.dcl.eth", kind: "NAME" } });
    const RECORD_GAS = 44_000n;
    const kept = () => keptTransfer(account, { chainId: TEST_CHAIN, contractAddress: REGISTRAR, tokenId: "9" }, records);
    /** Its record goes, the page sees it go, and closes before the NAME's own step is signed. */
    const leaveHalfway = async (to = ANA) => {
      const s = store(name(to));
      await s.refresh();
      const sign = signer.signTransaction;
      signer.signTransaction = async (tx, guard) => {
        if (!tx.data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) {
          s.end();
          throw new Error("the page closed");
        }
        return sign(tx, guard);
      };
      await s.confirm();
      signer.signTransaction = sign;
      expect([controller, owner]).toEqual([to, account]);
    };
    beforeEach(() => {
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 130_000n);
    });

    /** Its record goes, then the fee rises past what was confirmed before its own step. */
    const feeRisesAfterRecord = async () => {
      const s = store(name());
      await s.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        const hash = broadcast(raw);
        if (isRecord(raw)) chain.baseFee = 50_000_000_000n;
        return hash;
      };
      expect(await s.confirm()).toBe(false);
      chain.broadcast = broadcast;
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] });
      return s;
    };

    it("should say that another transaction goes first when its new fee meets one, say it again while that one is on its way, and send the rest once it ends", async () => {
      const s = await feeRisesAfterRecord();
      // Meanwhile another tab sends a transfer of another token, which the node has.
      const nonce = parseTransaction(raws[0]!).nonce! + 1;
      const elsewhere = { purchase: purchaseKey(transfer(BETO, { tokenId: "8" }), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b6".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      const refusedForIt = {
        send: { kind: "failed", reason: "rejected", cause: "another-pending", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] },
        waitsForAnother: { hash: elsewhere.hash },
        stillHeld: true,
        stillGiven: true,
      };
      expect(await s.confirmFee()).toBe(false);
      expect(s.snapshot()).toMatchObject(refusedForIt);
      expect(raws).toHaveLength(1);
      // Read again while it is on its way: the same screen.
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ ...refusedForIt, review: null });
      // Read again once it went through: the rest is reviewed at the fee now, and goes.
      chain.receipts.set(elsewhere.hash, { status: 1, gasUsed: 130_000n, price: 1n, block: chain.block });
      chain.minedNonce = BigInt(nonce + 1);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: null, waitsForAnother: null, review: { steps: ["transfer"] } });
      expect(await s.confirm()).toBe(true);
      expect(raws.map(isRecord)).toEqual([true, false]);
      expect([controller, owner]).toEqual([ANA, ANA]);
    });

    it("should stop saying another transaction goes first once a read after it can't tell, and keep that the record went", async () => {
      const s = await feeRisesAfterRecord();
      const nonce = parseTransaction(raws[0]!).nonce! + 1;
      const elsewhere = { purchase: purchaseKey(transfer(BETO, { tokenId: "8" }), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b7".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      expect(await s.confirmFee()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ cause: "another-pending" });
      // The other one went through, and the read after it gets no answer for the transfer's gas.
      chain.receipts.set(elsewhere.hash, { status: 1, gasUsed: 130_000n, price: 1n, block: chain.block });
      chain.minedNonce = BigInt(nonce + 1);
      chain.estimate = () => {
        throw new RpcError("timeout", null);
      };
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: null, send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] } });
      expect(s.snapshot().send).not.toHaveProperty("cause");
      expect(raws).toHaveLength(1);
    });

    it("should keep that the record went when Check again over its new fee ends in a refusal", async () => {
      const s = await feeRisesAfterRecord();
      // Read again, the recipient now takes more gas than a transfer may: the rest can't go.
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 500_001n);
      await s.refresh();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "cannot-receive", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] });
      expect(raws).toHaveLength(1);
    });

    it("should say that another transaction goes first, with no hash to link, when another send holds the account's turn", async () => {
      const s = await feeRisesAfterRecord();
      let release!: () => void;
      const held = turn(account, TEST_CHAIN, () => new Promise<void>((done) => (release = done)));
      expect(await s.confirmFee()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "another-pending" }, waitsForAnother: { hash: null } });
      expect(raws).toHaveLength(1);
      release();
      await held;
    });

    it("should say both steps and the fee of both, then hand over the record and give the NAME", async () => {
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ approve: null, steps: ["record", "transfer"], transfer: { to: ANA }, fee: { likely: (RECORD_GAS + 130_000n) * 11_000_000_000n, max: (52_800n + 156_000n) * 21_000_000_000n } });
      expect(await s.confirm()).toBe(true);
      expect(raws.map(isRecord)).toEqual([true, false]);
      expect([controller, owner]).toEqual([ANA, ANA]);
      expect(s.snapshot().done).toMatchObject({ kind: "transferred", steps: [{ step: "record", state: "confirmed", fee: 130_000n }, { step: "transfer", state: "confirmed", fee: 130_000n }] });
      // An older page reads the step by the name it knows.
      expect(records.show(account).map((r) => r.step)).toEqual(["approve", "buy"]);
    });

    it("should give a NAME to a recipient that estimates near the ceiling, its margin stopping there, with no new fee", async () => {
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 450_000n);
      const s = store(name());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "transferred" }, send: null });
      expect(raws.map(isRecord)).toEqual([true, false]);
      // Estimated with the review, before the record: the record doesn't change what the NAME's own step takes.
      expect(parseTransaction(raws[1]!).gas).toBe(500_000n);
    });

    it("should stop when the recipient estimates past the ceiling only once the record went, with the NAME still the account's", async () => {
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : controller === ANA ? 520_000n : 450_000n);
      const s = store(name());
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, stillHeld: true });
      expect(raws.map(isRecord)).toEqual([true]);
      expect([controller, owner]).toEqual([ANA, account]);
    });

    it("should leave the NAME theirs when the second one is turned down, and take one step to try again", async () => {
      const s = store(name());
      await s.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        status = isRecord(raw) ? 1 : 0;
        return broadcast(raw);
      };
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "failed" }] }, stillHeld: true, stillGiven: true });
      expect(owner).toBe(account);
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
      chain.broadcast = broadcast;
      status = 1;
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ steps: ["transfer"], fee: { max: 156_000n * 21_000_000_000n } });
      expect(await s.confirm()).toBe(true);
      expect(raws.map(isRecord)).toEqual([true, false, false]);
      expect(owner).toBe(ANA);
      expect(kept()).toBeNull();
    });

    it("should keep the record that went and the transfer that was turned down, with its fee, when Try again ends in a refusal", async () => {
      const s = store(name());
      await s.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        status = isRecord(raw) ? 1 : 0;
        return broadcast(raw);
      };
      expect(await s.confirm()).toBe(false);
      chain.broadcast = broadcast;
      status = 1;
      const turnedDown = s.snapshot().send;
      expect(turnedDown).toMatchObject({ kind: "failed", reason: "reverted", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "failed", fee: expect.any(BigInt) }] });
      // Read again, the recipient now takes more gas than a transfer may: no new try goes.
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 500_001n);
      await s.refresh();
      expect(s.snapshot().send).toEqual({ kind: "failed", reason: "rejected", cause: "cannot-receive", steps: turnedDown!.kind === "failed" ? turnedDown!.steps : [] });
      expect(raws).toHaveLength(2);
    });

    it("should keep the record that went, with its fee, when Try again over a transfer the network lost ends in a refusal", async () => {
      const s = store(name());
      await s.refresh();
      const broadcast = chain.broadcast;
      // The record is mined; the network never gets the NAME's own step.
      chain.broadcast = (raw) => {
        fate = isRecord(raw) ? "mined" : "lost";
        return broadcast(raw);
      };
      await s.confirm();
      chain.broadcast = broadcast;
      fate = "mined";
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      clock += LOST_AFTER_MS;
      // Read again, the recipient now takes more gas than a transfer may: no new try goes.
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 500_001n);
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "cannot-receive", steps: [{ step: "record", state: "confirmed", fee: expect.any(BigInt) }, { step: "transfer", state: "waiting" }] }, halfway: true });
      // The lost transfer can still go through: the screen says nothing more was sent, not that the transfer wasn't.
      expect(s.snapshot().stillOut).toEqual([ANA]);
      expect(raws).toHaveLength(2);
    });

    it("should say after a reload that only the record went, and go on from there", async () => {
      const first = store(name());
      await first.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        // The page goes away between the two.
        first.end();
        return broadcast(raw);
      };
      await first.confirm();
      chain.broadcast = broadcast;
      expect(raws.map(isRecord)).toEqual([true]);
      const again = store(name());
      again.start();
      await until(() => again.snapshot().send !== null);
      expect(again.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] }, wentTo: null, stillHeld: true, stillGiven: true });
      await again.refresh();
      expect(again.snapshot().review?.steps).toEqual(["transfer"]);
    });

    it("should read after a reload whose the NAME is and who controls it at one block, while blocks are made between the reads", async () => {
      const first = store(name());
      await first.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        first.end();
        return broadcast(raw);
      };
      await first.confirm();
      chain.broadcast = broadcast;
      // Two blocks on, the NAME is the recipient's, from another device, and they hand its record on in the same block.
      const moved = chain.block + 2n;
      const read = { name: [] as bigint[], record: [] as bigint[] };
      const nameKey = `${REGISTRAR}:${toFunctionSelector("ownerOf(uint256)")}`;
      const recordKey = `${ENS}:${toFunctionSelector("owner(bytes32)")}`;
      const ownerOf = chain.calls.get(nameKey) as (call: ChainCall) => Hex;
      const recordOwner = chain.calls.get(recordKey) as (call: ChainCall) => Hex;
      chain.calls.set(nameKey, (call) => {
        read.name.push(call.block!);
        owner = call.block! < moved ? account : ANA;
        const answer = ownerOf(call);
        // A block is made each time the NAME is read.
        chain.block += 1n;
        return answer;
      });
      chain.calls.set(recordKey, (call) => {
        read.record.push(call.block!);
        controller = call.block! < moved ? ANA : SOMEBODY;
        return recordOwner(call);
      });
      // And each time the head is asked for: two reads of it never answer one block.
      chain.headAnswers = {
        get length() {
          return 1;
        },
        shift: () => (chain.block += 1n),
      } as unknown as bigint[];
      const again = store(name());
      again.start();
      await until(() => again.snapshot().send !== null);
      chain.headAnswers = undefined;
      const at = read.record.at(-1)!;
      expect(read.name.at(-1)).toBe(at);
      // As it was at that block: still the account's and controlled by the recipient, or neither.
      expect(again.snapshot()).toMatchObject({ stillHeld: at < moved, stillGiven: at < moved });
    });

    it("should open the dialog on one left halfway, until the NAME goes or another record does", async () => {
      await leaveHalfway();
      expect(records.show(account).map((r) => [r.step, r.outcome])).toEqual([["approve", "success"]]);
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
      await leaveHalfway(BETO);
      expect(kept()).toEqual({ to: BETO, others: [], halfway: true });
      const s = store(name(BETO));
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(kept()).toBeNull();
    });

    it("should say that it moved when its own step stops for another reason after the NAME left", async () => {
      const s = store(name());
      await s.refresh();
      const sign = signer.signTransaction;
      signer.signTransaction = async (tx, guard) => {
        if (tx.data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) return sign(tx, guard);
        owner = SOMEBODY;
        throw new Error("the wallet didn't load");
      };
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, stillHeld: false });
    });

    it("should keep no transfer halfway when the record was turned down", async () => {
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        status = isRecord(raw) ? 0 : 1;
        return broadcast(raw);
      };
      const s = store(name());
      await s.refresh();
      await s.confirm();
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted", steps: [{ step: "record", state: "failed" }, { step: "transfer", state: "waiting" }] });
      expect(records.show(account).map((r) => [r.step, r.outcome])).toEqual([["approve", "reverted"]]);
      expect(kept()).toBeNull();
    });

    it("should not say that the NAME is theirs when it left from another device before its own step", async () => {
      await leaveHalfway();
      owner = SOMEBODY;
      const s = store(name());
      s.start();
      await until(() => s.snapshot().send !== null);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, wentTo: null, stillHeld: false });
    });

    it("should not say it either when its own step is turned down because it left, or when nobody says whose it is", async () => {
      const turnedDown = async (then: () => void) => {
        records = memoryRecords();
        owner = controller = account;
        status = 1;
        const s = store(name());
        await s.refresh();
        const broadcast = chain.broadcast;
        chain.broadcast = (raw) => {
          if (!isRecord(raw)) {
            then();
            status = 0;
          }
          return broadcast(raw);
        };
        await s.confirm();
        chain.broadcast = broadcast;
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "reverted" });
        return s.snapshot().stillHeld;
      };
      expect(await turnedDown(() => void (owner = SOMEBODY))).toBe(false);
      expect(await turnedDown(() => void chain.calls.delete(`${REGISTRAR}:${toFunctionSelector("ownerOf(uint256)")}`))).toBeNull();
    });

    it("should hand the record over again for somebody else, and say that no NAME may arrive at the first", async () => {
      fate = "lost";
      const first = store(name());
      await first.refresh();
      await first.confirm();
      clock += LOST_AFTER_MS;
      fate = "mined";
      const s = store(name(BETO));
      await s.refresh();
      expect(s.snapshot().review).toMatchObject({ steps: ["record", "transfer"], transfer: { to: BETO, earlier: [] } });
      const lost = parseTransaction(raws[0]!);
      expect(await s.confirm()).toBe(true);
      expect(parseTransaction(raws[1]!).nonce).toBe(lost.nonce);
      expect(parseTransaction(raws[1]!).maxFeePerGas! * 8n).toBeGreaterThanOrEqual(lost.maxFeePerGas! * 9n);
      expect([controller, owner]).toEqual([BETO, BETO]);
    });

    it("should not take a record that went to somebody for the NAME", async () => {
      const first = store(name());
      await first.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        first.end();
        return broadcast(raw);
      };
      await first.confirm();
      chain.broadcast = broadcast;
      // Sold from elsewhere before the NAME went.
      owner = SOMEBODY;
      const s = store(name(BETO));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { cause: "moved" }, wentTo: null });
      owner = ANA;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ send: { cause: "moved" }, wentTo: null });
    });

    it("should take one step when its record is already theirs, and stop if it isn't by then", async () => {
      controller = ANA;
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["transfer"]);
      controller = SOMEBODY;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "record-moved" });
      expect(s.snapshot()).toMatchObject({ stillHeld: true, stillGiven: false });
      expect(signer.signed).toEqual([]);
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["record", "transfer"]);
    });

    it("should keep what it read of a NAME left halfway when it is read again and waits for another send", async () => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ stillHeld: true, stillGiven: true, halfway: true });
      status = 1;
      // Another tab sends the NAME to somebody else, which the node has; this one checks again meanwhile.
      const nonce = chain.pendingNonce;
      const elsewhere = { purchase: purchaseKey(name(BETO), TEST_CHAIN), step: "buy" as const, attempt: "elsewhere", hash: `0x${"b9".repeat(32)}` as Hex, nonce, maxFee: "1", sentAt: clock };
      records.write(account, [...records.read(account), elsewhere]);
      chain.known.add(elsewhere.hash);
      chain.pendingNonce = nonce + 1;
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ waitsForAnother: { hash: elsewhere.hash }, stillHeld: true, stillGiven: true, halfway: true });
    });

    it("should keep what it read of a NAME left halfway while it is read again", async () => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed" }, stillHeld: true, stillGiven: true, halfway: true });
      status = 1;
      const reading = s.refresh();
      expect(s.snapshot()).toMatchObject({ busy: true, stillHeld: true, stillGiven: true, halfway: true });
      await reading;
      // The rest's review takes its place, in the same write that drops what was kept.
      expect(s.snapshot()).toMatchObject({ busy: false, send: null, review: { steps: ["transfer"] }, stillHeld: null, stillGiven: null, halfway: false });
    });

    it.each([
      [
        "a new try can't reach its recipient",
        () => {
          code.set(ANA, "0x6001");
          chain.estimate = () => {
            throw new RpcError("execution reverted", 3);
          };
        },
        { send: { kind: "failed", reason: "rejected", cause: "cannot-receive" } },
      ],
      [
        "the node doesn't answer",
        () => {
          chain.estimate = () => {
            throw new RpcError("timeout", null);
          };
        },
        { send: { kind: "failed", reason: "reverted" } },
      ],
    ])("should keep what it read of a NAME left halfway when it is read again and %s", async (_, then, shown) => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ stillHeld: true, stillGiven: true, halfway: true });
      status = 1;
      then();
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ ...shown, stillHeld: true, stillGiven: true, halfway: true });
    });

    it("should still say that only the record went when a one-step try is turned down, and after a reload", async () => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["transfer"]);
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] }, stillHeld: true, stillGiven: true, halfway: true });
      status = 1;
      const again = store(name());
      again.start();
      await until(() => again.snapshot().send !== null);
      expect(again.snapshot()).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] }, stillHeld: true, stillGiven: true });
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
    });

    it("should still say that it was left halfway when a one-step try is turned down and neither can be read since", async () => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["transfer"]);
      let sent = false;
      const down = (key: string) => {
        const answer = chain.calls.get(key) as (call: ChainCall) => Hex;
        chain.calls.set(key, (call) => {
          if (sent) throw new RpcError("down", null);
          return answer(call);
        });
      };
      down(`${REGISTRAR}:${toFunctionSelector("ownerOf(uint256)")}`);
      down(`${ENS}:${toFunctionSelector("owner(bytes32)")}`);
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => ((sent = true), broadcast(raw));
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] }, stillHeld: null, stillGiven: null, halfway: true });
    });

    it("should still say that it was left halfway when a one-step try is turned down and no head can be read since", async () => {
      await leaveHalfway();
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["transfer"]);
      let sent = false;
      let head = chain.block;
      Object.defineProperty(chain, "block", {
        configurable: true,
        get: () => {
          if (sent) throw new RpcError("down", null);
          return head;
        },
        set: (block: bigint) => void (head = block),
      });
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        const hash = broadcast(raw);
        sent = true;
        return hash;
      };
      status = 0;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "reverted", steps: [{ step: "transfer", state: "failed" }] }, stillHeld: null, stillGiven: null, halfway: true });
    });

    it("should go on with one left halfway when its record step was put away and arrived after all", async () => {
      fate = "lost";
      const s = store(name());
      await s.refresh();
      await s.confirm();
      expect(raws.map(isRecord)).toEqual([true]);
      clock += LOST_AFTER_MS;
      await s.dismiss();
      expect(kept()).toBeNull();
      fate = "mined";
      mine(raws[0]!);
      // Read again, as the account's next send reads every record.
      records.write(account, await resolveRecords(TEST_CHAIN, account, records.read(account), clock));
      expect(records.show(account)).toEqual([expect.objectContaining({ step: "approve", outcome: "success", dismissed: true })]);
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
    });

    it("should go on with one left halfway when its record step was sent twice at one nonce, both put away, and the first arrived", () => {
      const key = purchaseKey(name(), TEST_CHAIN);
      records.write(account, [
        { purchase: key, step: "approve", attempt: "first", hash: `0x${"a1".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - 2 * LOST_AFTER_MS, outcome: "success", block: "99", settledAt: clock, dismissed: true },
        { purchase: key, step: "approve", attempt: "again", hash: `0x${"a2".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, outcome: "dropped", settledAt: clock, dismissed: true },
      ]);
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
    });

    it("should go on with one left halfway when a try for somebody else took its record step's nonce, was put away, and the record arrived", () => {
      records.write(account, [
        { purchase: purchaseKey(name(), TEST_CHAIN), step: "approve", attempt: "first", hash: `0x${"a1".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - 2 * LOST_AFTER_MS, outcome: "success", block: "99", settledAt: clock, dismissed: true },
        { purchase: purchaseKey(name(BETO), TEST_CHAIN), step: "approve", attempt: "instead", hash: `0x${"b1".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: clock - LOST_AFTER_MS, outcome: "dropped", settledAt: clock, dismissed: true },
      ]);
      // The record went to ANA, so ANA controls the NAME, whatever was tried at that nonce since.
      expect(kept()).toEqual({ to: ANA, others: [], halfway: true });
    });

    it("should hand over no record to a contract that can't receive the NAME", async () => {
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => {
        if (data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) return RECORD_GAS;
        throw new RpcError("execution reverted", 3);
      };
      const s = store(name());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { cause: "cannot-receive" } });
    });

    it("should not blame the recipient for a record that can't be handed over", async () => {
      code.set(ANA, "0x6001");
      chain.estimate = ({ data }) => {
        if (data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) throw new RpcError("execution reverted", 3);
        return 130_000n;
      };
      const s = store(name());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: null });
    });

    it("should confirm only what is left when the fee goes up between the two", async () => {
      const s = store(name());
      await s.refresh();
      const broadcast = chain.broadcast;
      chain.broadcast = (raw) => {
        chain.baseFee = 60_000_000_000n;
        return broadcast(raw);
      };
      expect(await s.confirm()).toBe(false);
      chain.broadcast = broadcast;
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }], confirmedMax: 156_000n * 21_000_000_000n });
      expect(s.snapshot()).toMatchObject({ stillHeld: true, stillGiven: true });
      expect(await s.confirmFee()).toBe(true);
      expect(raws.map(isRecord)).toEqual([true, false]);
      expect(owner).toBe(ANA);
    });

    describe("when the recipient stops taking the NAME after the review", () => {
      const refuses = () => {
        chain.estimate = ({ data }) => {
          if (data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) return RECORD_GAS;
          throw new RpcError("execution reverted", 3);
        };
      };
      beforeEach(() => void code.set(ANA, "0x6001"));

      it("should hand over no record, and say that the address can't receive it", async () => {
        const s = store(name());
        await s.refresh();
        expect(s.snapshot().review?.steps).toEqual(["record", "transfer"]);
        refuses();
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "cannot-receive" }, stillHeld: null });
        expect(signer.signed).toEqual([]);
        expect(raws).toEqual([]);
        expect([controller, owner]).toEqual([account, account]);
      });

      it("should drop the record's signature when it stops while the wallet signs", async () => {
        const s = store(name());
        await s.refresh();
        const sign = signer.signTransaction;
        signer.signTransaction = async (tx, guard) => {
          refuses();
          return sign(tx, guard);
        };
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "cannot-receive" });
        expect(signer.signed).toHaveLength(1);
        expect(raws).toEqual([]);
        expect([controller, owner]).toEqual([account, account]);
      });

      it("should hand over no record when the NAME would take more gas than was confirmed for it", async () => {
        chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 300_000n);
        const s = store(name());
        await s.refresh();
        chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("reclaim(uint256,address)")) ? RECORD_GAS : 400_000n);
        expect(await s.confirm()).toBe(false);
        expect(signer.signed).toEqual([]);
        expect(raws).toEqual([]);
        expect(controller).toBe(account);
      });
    });

    describe("when its record leaves the recipient after it went", () => {
      it("should not give the NAME, and hand the record over again on a new try", async () => {
        const s = store(name());
        await s.refresh();
        const broadcast = chain.broadcast;
        chain.broadcast = (raw) => {
          const hash = broadcast(raw);
          // Handed on from another device once it went.
          if (isRecord(raw)) controller = SOMEBODY;
          return hash;
        };
        expect(await s.confirm()).toBe(false);
        chain.broadcast = broadcast;
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "record-moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer" }] }, stillHeld: true });
        expect(raws.map(isRecord)).toEqual([true]);
        // Nothing was signed for the NAME.
        expect(signer.signed).toHaveLength(1);
        expect(owner).toBe(account);
        await s.refresh();
        expect(s.snapshot().review?.steps).toEqual(["record", "transfer"]);
        expect(await s.confirm()).toBe(true);
        expect([controller, owner]).toEqual([ANA, ANA]);
      });

      it("should drop the NAME's signature when its record leaves while the wallet signs", async () => {
        const s = store(name());
        await s.refresh();
        const sign = signer.signTransaction;
        signer.signTransaction = async (tx, guard) => {
          if (!tx.data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) controller = SOMEBODY;
          return sign(tx, guard);
        };
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "record-moved" });
        expect(signer.signed).toHaveLength(2);
        expect(raws.map(isRecord)).toEqual([true]);
        expect(owner).toBe(account);
      });

      it("should keep why it stopped and say what was read last when the record is back with the recipient by then", async () => {
        const s = store(name());
        await s.refresh();
        const sign = signer.signTransaction;
        signer.signTransaction = async (tx, guard) => {
          if (!tx.data.startsWith(toFunctionSelector("reclaim(uint256,address)"))) controller = SOMEBODY;
          return sign(tx, guard);
        };
        // Read with somebody else once, by the check that drops the signature, then handed back from another device.
        const recordKey = `${ENS}:${toFunctionSelector("owner(bytes32)")}`;
        const recordOwner = chain.calls.get(recordKey) as (call: ChainCall) => Hex;
        chain.calls.set(recordKey, (call) => {
          const answer = recordOwner(call);
          if (controller === SOMEBODY) controller = ANA;
          return answer;
        });
        expect(await s.confirm()).toBe(false);
        signer.signTransaction = sign;
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "record-moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] }, stillHeld: true, stillGiven: true });
        expect(raws.map(isRecord)).toEqual([true]);
        // What a new try takes is what that last reading says: the NAME's own step alone.
        await s.refresh();
        expect(s.snapshot().review?.steps).toEqual(["transfer"]);
        expect(await s.confirm()).toBe(true);
        expect(raws.map(isRecord)).toEqual([true, false]);
        expect([controller, owner]).toEqual([ANA, ANA]);
      });
    });

    describe("when its record leaves the recipient while the NAME waits for its turn", () => {
      /** Its record goes and is handed on from another device; `then` runs once it went. */
      const recordGoesAndMoves = (then = () => {}) => {
        const broadcast = chain.broadcast;
        chain.broadcast = (raw) => {
          const hash = broadcast(raw);
          if (isRecord(raw)) {
            controller = SOMEBODY;
            then();
          }
          return hash;
        };
        return () => void (chain.broadcast = broadcast);
      };

      it("should say so when the fee goes up, with no new fee to confirm for a NAME that can't go", async () => {
        const s = store(name());
        await s.refresh();
        const restoreBroadcast = recordGoesAndMoves(() => void (chain.baseFee = 60_000_000_000n));
        expect(await s.confirm()).toBe(false);
        restoreBroadcast();
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "record-moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] }, stillHeld: true, stillGiven: false });
        expect(await s.confirmFee()).toBe(false);
        expect(signer.signed).toHaveLength(1);
        expect(raws.map(isRecord)).toEqual([true]);
        await s.refresh();
        expect(s.snapshot().review?.steps).toEqual(["record", "transfer"]);
      });

      it("should say after a reload that the record isn't the recipient's anymore", async () => {
        const first = store(name());
        await first.refresh();
        const restoreBroadcast = recordGoesAndMoves(() => first.end());
        await first.confirm();
        restoreBroadcast();
        expect(raws.map(isRecord)).toEqual([true]);
        const again = store(name());
        again.start();
        await until(() => again.snapshot().send !== null);
        expect(again.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] }, stillHeld: true, stillGiven: false });
        await again.refresh();
        expect(again.snapshot().review?.steps).toEqual(["record", "transfer"]);
      });

      it("should say after a reload that it couldn't read who controls it", async () => {
        await leaveHalfway();
        chain.calls.delete(`${ENS}:${toFunctionSelector("owner(bytes32)")}`);
        const again = store(name());
        again.start();
        await until(() => again.snapshot().send !== null);
        expect(again.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected" }, stillHeld: true, stillGiven: null });
      });
    });

    describe("when the NAME's own step needs a new fee once its record went", () => {
      /** Once its record went, `then` runs; the NAME's own step then needs a new fee, read by the store or refused by the sender. */
      const afterRecord = (by: "store" | "sender", then: () => void) => {
        let went = false;
        const broadcast = chain.broadcast;
        chain.broadcast = (raw) => {
          const hash = broadcast(raw);
          if (isRecord(raw)) {
            went = true;
            if (by === "store") {
              then();
              chain.baseFee = 60_000_000_000n;
            }
          }
          return hash;
        };
        const estimate = chain.estimate;
        // The sender's own estimate, after it read the NAME was still there: past what was confirmed, and dearer by then.
        chain.estimate = (call) => {
          if (!went || by !== "sender" || isRecordCall(call.data)) return estimate(call);
          then();
          chain.baseFee = 60_000_000_000n;
          return 400_000n;
        };
      };
      const isRecordCall = (data: Hex) => data.startsWith(toFunctionSelector("reclaim(uint256,address)"));

      it.each(["store", "sender"] as const)("should say that the NAME left, with no new fee to confirm, when the %s finds the fee moved", async (by) => {
        const s = store(name());
        await s.refresh();
        afterRecord(by, () => void (owner = SOMEBODY));
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved", steps: [{ step: "record", state: "confirmed" }, { step: "transfer", state: "waiting" }] }, stillHeld: false, stillGiven: true, wentTo: null });
        expect(await s.confirmFee()).toBe(false);
        expect(signer.signed).toHaveLength(1);
        expect(raws.map(isRecord)).toEqual([true]);
      });

      it.each(["store", "sender"] as const)("should say that control of it changed, with no new fee to confirm, when the %s finds the fee moved", async (by) => {
        const s = store(name());
        await s.refresh();
        afterRecord(by, () => void (controller = SOMEBODY));
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "record-moved" }, stillHeld: true, stillGiven: false });
        expect(await s.confirmFee()).toBe(false);
        expect(signer.signed).toHaveLength(1);
      });

      it.each(["store", "sender"] as const)("should be done when the %s finds the fee moved and the NAME already with its recipient", async (by) => {
        const s = store(name());
        await s.refresh();
        // An earlier try of its own step, which the network lost, arrives meanwhile.
        afterRecord(by, () => void (owner = ANA));
        expect(await s.confirm()).toBe(true);
        expect(s.snapshot()).toMatchObject({ send: null, done: { kind: "transferred" }, wentTo: ANA });
        expect(await s.confirmFee()).toBe(false);
        expect(signer.signed).toHaveLength(1);
      });

      it("should say that the NAME left before that its control changed", async () => {
        const s = store(name());
        await s.refresh();
        afterRecord("store", () => {
          owner = SOMEBODY;
          controller = SOMEBODY;
        });
        expect(await s.confirm()).toBe(false);
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", reason: "rejected", cause: "moved" }, stillHeld: false, stillGiven: false });
      });
    });

    it("should open on nothing once a NAME's transfer sent after its record was dismissed", async () => {
      await leaveHalfway();
      fate = "lost";
      const s = store(name());
      await s.refresh();
      expect(s.snapshot().review?.steps).toEqual(["transfer"]);
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
      expect(kept()).toEqual({ to: ANA, others: [], halfway: false });
      clock += LOST_AFTER_MS;
      fate = "mined";
      await s.dismiss();
      expect(kept()).toBeNull();
      // A record handed over since is one to go on with again.
      await leaveHalfway(BETO);
      expect(kept()).toEqual({ to: BETO, others: [], halfway: true });
    });
  });
});
