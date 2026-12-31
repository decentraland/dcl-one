// A LAND an email account rents on Ethereum from a lessor's signed listing, over a chain whose rentals change only when a
// transaction is mined.
import { decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, parseAbi, parseTransaction, toFunctionSelector, type Abi, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RentalListing } from "@catalyst-api/market/RentalListing";
import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { landNetwork } from "@shop/land/contracts";
import { RENTALS_ABI } from "@shop/land/rentalsAbi";
import { registerBoundSender } from "@shop/market/lib/intentProvider";
import { manaToken } from "@shop/market/lib/contracts";
import { rentGasLimit, rentParcelsLimit, TRANSACTION_GAS_LIMIT } from "@shop/market/lib/gasLimits";
import { RpcError } from "../lib/rpc";
import { EthereumPurchaseStore, SETTLED_RECENT_MS } from "./purchase";
import { LOST_AFTER_MS } from "./resolve";
import { createEthereumSender } from "./sender";
import { fakeChain, installChain, memoryRecords, pageTurn, queueLock, testSigner, TEST_CHAIN, type FakeChain } from "./testing";
import { keptRent, rentedDays } from "./persisted";
import { purchaseKey, rentKey, rentTerms, spenderLabel, type EthereumPurchase } from "./venue";

const NOW = 1_800_000_000_000;
const DAY = 86_400n;
const net = landNetwork(TEST_CHAIN);
const LAND = net.land.toLowerCase();
const ESTATE = net.estate.toLowerCase();
const RENTALS = net.rentals.toLowerCase();
const MANA = manaToken(TEST_CHAIN).address.toLowerCase();
const LESSOR = `0x${"1e".repeat(20)}`;
const SOMEBODY = `0x${"c9".repeat(20)}`;
const FINGERPRINT = `0x${"f0".repeat(32)}` as Hex;
const PER_DAY = 10n ** 18n;
const TOKEN_READS = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "function isApprovedForAll(address, address) view returns (bool)",
  "function getApproved(uint256) view returns (address)",
  "function getEstateSize(uint256) view returns (uint256)",
  "function verifyFingerprint(uint256,bytes) view returns (bool)",
]);
type Rent = Extract<EthereumPurchase, { kind: "rent" }>;

describe("a rent on Ethereum", () => {
  let chain: FakeChain;
  let restore: () => void;
  let account: string;
  let records: ReturnType<typeof memoryRecords>;
  let signer: ReturnType<typeof testSigner>;
  let clock: number;
  /** What the Rentals contract holds of the LAND: who lent it, who rents it, and until when, in seconds. */
  let rental: { lessor: string; tenant: string; end: bigint };
  let indexes: [bigint, bigint, bigint];
  let owner: string;
  let lessorApproved: boolean;
  let allowance: bigint;
  let size: bigint;
  let sameParcels: boolean;
  let fate: "mined" | "kept" | "lost";
  let status: 0 | 1;
  let raws: Hex[];
  let turn: ReturnType<typeof pageTurn>;

  const listing = (over: Partial<RentalListing> = {}): RentalListing => ({
    id: "rental-1",
    nftId: "nft-1",
    category: "parcel",
    searchText: "",
    network: "ETHEREUM",
    chainId: TEST_CHAIN,
    expiration: Number(1_800_000_000n + 30n * DAY) * 1000,
    signature: `0x${"ab".repeat(64)}1b`,
    nonces: ["0", "0", "0"],
    tokenId: "7",
    contractAddress: LAND,
    rentalContractAddress: RENTALS,
    lessor: LESSOR,
    tenant: null,
    status: "open",
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    periods: [{ minDays: 7, maxDays: 7, pricePerDay: PER_DAY.toString() }],
    target: "0x0000000000000000000000000000000000000000",
    rentedDays: null,
    ...over,
  });
  const rent = (over: Partial<Rent> = {}, list: Partial<RentalListing> = {}): Rent => ({ kind: "rent", rental: listing(list), index: 0, days: 7, item: { name: "Parcel", kind: "LAND" }, ...over });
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
  const accepted = (raw: Hex) => decodeFunctionData({ abi: RENTALS_ABI, data: parseTransaction(raw).data! });
  const isApprove = (raw: Hex) => parseTransaction(raw).to!.toLowerCase() === MANA;
  /** Mines a raw transaction: an approve sets the allowance, an accept starts the rental and bumps the LAND's index. */
  const mine = (raw: Hex) => {
    const tx = parseTransaction(raw);
    if (status === 0) {
      // Turned down: nothing changes.
    } else if (isApprove(raw)) allowance = decodeFunctionData({ abi: erc20Abi, data: tx.data! }).args![1] as bigint;
    else {
      const [, , , days] = accepted(raw).args as readonly [unknown, string, bigint, bigint, Hex];
      rental = { lessor: LESSOR, tenant: account, end: chain.time + days * DAY };
      owner = RENTALS;
      indexes = [indexes[0], indexes[1], indexes[2] + 1n];
      allowance = 0n;
    }
    chain.receipts.set(keccak256(raw), { status, gasUsed: 100_000n, price: 1n, block: chain.block });
    chain.minedNonce = BigInt(tx.nonce!) + 1n;
    chain.pendingNonce = tx.nonce! + 1;
  };
  /** A later block, as after a reload. */
  const later = (seconds: bigint) => {
    chain.block += 10n;
    chain.time += seconds;
    clock += Number(seconds) * 1000;
  };

  beforeEach(() => {
    chain = fakeChain();
    signer = testSigner();
    account = signer.address;
    records = memoryRecords();
    clock = NOW;
    rental = { lessor: "0x0000000000000000000000000000000000000000", tenant: "0x0000000000000000000000000000000000000000", end: 0n };
    indexes = [0n, 0n, 0n];
    owner = LESSOR;
    lessorApproved = true;
    allowance = 0n;
    size = 2n;
    sameParcels = true;
    fate = "mined";
    status = 1;
    raws = [];
    turn = pageTurn();
    const answer = (to: string, abi: Abi, functionName: string, result: () => unknown) =>
      chain.calls.set(`${to}:${toFunctionSelector((abi as readonly { type: string; name?: string }[]).find((f) => f.type === "function" && f.name === functionName) as never)}`, () =>
        encodeFunctionResult({ abi, functionName, result: result() } as never),
      );
    answer(MANA, erc20Abi, "balanceOf", () => 100n * PER_DAY);
    answer(MANA, erc20Abi, "allowance", () => allowance);
    answer(RENTALS, RENTALS_ABI, "getRental", () => [rental.lessor, rental.tenant, rental.end]);
    answer(RENTALS, RENTALS_ABI, "getContractIndex", () => indexes[0]);
    answer(RENTALS, RENTALS_ABI, "getSignerIndex", () => indexes[1]);
    answer(RENTALS, RENTALS_ABI, "getAssetIndex", () => indexes[2]);
    for (const contract of [LAND, ESTATE]) {
      answer(contract, TOKEN_READS, "ownerOf", () => owner);
      answer(contract, TOKEN_READS, "isApprovedForAll", () => lessorApproved);
      answer(contract, TOKEN_READS, "getApproved", () => "0x0000000000000000000000000000000000000000");
    }
    answer(ESTATE, TOKEN_READS, "getEstateSize", () => size);
    answer(ESTATE, TOKEN_READS, "verifyFingerprint", () => sameParcels);
    chain.estimate = ({ data }) => (data.startsWith(toFunctionSelector("approve(address,uint256)")) ? 46_000n : 400_000n);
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

  describe("when the LAND is listed", () => {
    it("should review the days' MANA, authorize exactly that, and rent it for the account", async () => {
      const s = store(rent());
      await s.refresh();
      expect(s.snapshot()).toMatchObject({
        funds: { mana: { needed: 7n * PER_DAY } },
        review: { price: 7n * PER_DAY, approve: 7n * PER_DAY, steps: ["approve", "rent"], rent: { operator: account, days: 7, contract: false, onPolygon: false } },
      });
      expect(await s.confirm()).toBe(true);
      expect(s.snapshot()).toMatchObject({ done: { kind: "rented" }, send: null });
      expect(raws).toHaveLength(2);
      const [spender, amount] = decodeFunctionData({ abi: erc20Abi, data: parseTransaction(raws[0]!).data! }).args as readonly [string, bigint];
      expect({ spender: spender.toLowerCase(), amount }).toEqual({ spender: RENTALS, amount: 7n * PER_DAY });
      const [sent, operator, index, days, fingerprint] = accepted(raws[1]!).args as readonly [{ signer: string; tokenId: bigint; expiration: bigint }, string, bigint, bigint, Hex];
      expect({ signer: sent.signer.toLowerCase(), tokenId: sent.tokenId, expiration: sent.expiration }).toEqual({ signer: LESSOR, tokenId: 7n, expiration: 1_800_000_000n + 30n * DAY });
      expect({ operator: operator.toLowerCase(), index, days, fingerprint }).toEqual({ operator: account, index: 0n, days: 7n, fingerprint: `0x${"00".repeat(32)}` });
    });

    it("should keep its key per LAND, with the listing's signer, nonces, days and the review's time in the record", async () => {
      fate = "kept";
      allowance = 7n * PER_DAY;
      const s = store(rent());
      await s.refresh();
      void s.confirm();
      await until(() => records.show(account).length === 1);
      expect(purchaseKey(rent(), TEST_CHAIN)).toBe(`1:rent:${LAND}:7`);
      expect(records.show(account)[0]).toMatchObject({ purchase: `1:rent:${LAND}:7`, step: "buy", signer: LESSOR, nonces: ["0", "0", "0"], days: "7", pinnedAt: chain.time.toString() });
    });

    it("should let another address deploy to it when the page names one, and say when a contract lives there", async () => {
      allowance = 7n * PER_DAY;
      chain.code = (address) => (address.toLowerCase() === SOMEBODY ? "0x6001" : "0x");
      const s = store(rent({ operator: SOMEBODY }));
      await s.refresh();
      expect(s.snapshot().review?.rent).toEqual({ operator: SOMEBODY, days: 7, contract: true, onPolygon: false });
      await s.confirm();
      expect((accepted(raws.at(-1)!).args![1] as string).toLowerCase()).toBe(SOMEBODY);
    });

    it("should read nothing at the account's own address when it is the operator", async () => {
      allowance = 7n * PER_DAY;
      const asked: string[] = [];
      chain.code = (address) => {
        asked.push(address.toLowerCase());
        return "0x";
      };
      const s = store(rent());
      await s.refresh();
      expect(s.snapshot().review?.rent).toEqual({ operator: account, days: 7, contract: false, onPolygon: false });
      expect(asked).not.toContain(account);
    });

    it.each([
      ["a contract only on Polygon", (address: string, chainId: number): string => (address.toLowerCase() === SOMEBODY && chainId !== TEST_CHAIN ? "0x6001" : "0x"), true],
      ["Polygon unread", (address: string, chainId: number): string => {
        if (address.toLowerCase() === SOMEBODY && chainId !== TEST_CHAIN) throw new Error("polygon down");
        return "0x";
      }, null],
    ] as const)("should say of another operator what Polygon has at its address: %s", async (_, code, onPolygon) => {
      allowance = 7n * PER_DAY;
      chain.code = code;
      const s = store(rent({ operator: SOMEBODY }));
      await s.refresh();
      expect(s.snapshot().review?.rent).toEqual({ operator: SOMEBODY, days: 7, contract: false, onPolygon });
    });

    it("should give no review while the code at another operator's address can't be read", async () => {
      allowance = 7n * PER_DAY;
      chain.code = (address, chainId) => {
        if (address.toLowerCase() === SOMEBODY && chainId === TEST_CHAIN) throw new Error("node down");
        return "0x";
      };
      const s = store(rent({ operator: SOMEBODY }));
      await s.refresh();
      expect(s.snapshot().review).toBeNull();
      expect(raws).toHaveLength(0);
    });

    it("should refuse a listing signed for another Rentals contract", async () => {
      const s = store(rent({}, { rentalContractAddress: SOMEBODY }));
      await s.refresh();
      expect(s.snapshot().review).toBeNull();
      expect(raws).toHaveLength(0);
    });

    it("should send nothing, not even the MANA authorization, for a LAND reported as stolen", async () => {
      setShopClient({ market: { reportedToken: async () => ({ ok: true, data: { reported: true } }) } } as unknown as ShopClient);
      try {
        const s = store(rent());
        await s.refresh();
        expect(await s.confirm()).toBe(false);
        expect(raws).toHaveLength(0);
        expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "reported" });
      } finally {
        setShopClient(null);
      }
    });
  });

  describe("when the rent went through and the page comes back later", () => {
    it("should say it is rented, though the new review pins a later block and the listing's nonce moved", async () => {
      allowance = 7n * PER_DAY;
      const first = store(rent());
      await first.refresh();
      await first.confirm();
      expect(indexes[2]).toBe(1n);
      later(3_600n);
      clock += SETTLED_RECENT_MS;
      const again = store(rent());
      await again.refresh();
      expect(again.snapshot()).toMatchObject({ review: null, send: null, done: { kind: "rented" } });
    });

    it("should review it again once that rental ended", async () => {
      allowance = 7n * PER_DAY;
      const first = store(rent());
      await first.refresh();
      await first.confirm();
      later(8n * DAY);
      allowance = 7n * PER_DAY;
      const again = store(rent({}, { nonces: ["0", "0", "1"] }));
      await again.refresh();
      expect(again.snapshot().review).not.toBeNull();
    });
  });

  describe("when the page comes back to a rent from its records alone", () => {
    const followed = (): EthereumPurchase => ({ kind: "kept", key: purchaseKey(rent(), TEST_CHAIN), item: { name: "Parcel", kind: "LAND" } });

    it("should follow it as a rent, and end it rented once it confirms", async () => {
      fate = "kept";
      allowance = 7n * PER_DAY;
      const first = store(rent());
      await first.refresh();
      void first.confirm();
      await until(() => records.show(account).length === 1);
      // A reload: the listing isn't asked for, only the records are left.
      const kept = store(followed());
      await kept.refresh();
      expect(kept.snapshot().send).toMatchObject({ kind: "sending", steps: [{ step: "rent", state: "sent" }] });
      mine(raws.at(-1)!);
      await until(() => kept.snapshot().done !== null);
      expect(kept.snapshot()).toMatchObject({ send: null, done: { kind: "rented", steps: [{ step: "rent", state: "confirmed" }] } });
    });

    it("should review the rent the page asks for once the one it followed is gone", async () => {
      const kept = store(followed());
      await kept.refresh();
      kept.adopt(rent());
      await until(() => kept.snapshot().review !== null);
      expect(kept.snapshot().review).toMatchObject({ spender: "the Rentals contract", rent: { days: 7 } });
    });
  });

  describe("when the page asks for another rent of the same LAND while a new fee waits", () => {
    const periods = [
      { minDays: 7, maxDays: 7, pricePerDay: PER_DAY.toString() },
      { minDays: 30, maxDays: 30, pricePerDay: PER_DAY.toString() },
      { minDays: 7, maxDays: 7, pricePerDay: (2n * PER_DAY).toString() },
    ];
    const allowanceRead = () => `${MANA}:${toFunctionSelector("allowance(address,address)")}`;
    /** A rent whose fee moved at its send: a new one waits to be confirmed. */
    const feeMoved = async () => {
      allowance = 7n * PER_DAY;
      const s = store(rent({}, { periods }));
      await s.refresh();
      // The review's 400,000 sends 480,000; the send's estimate needs more, still under the LAND's cap.
      chain.estimate = () => 500_000n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      // The next read can't tell the allowance.
      const read = chain.calls.get(allowanceRead());
      chain.calls.set(allowanceRead(), () => {
        throw new RpcError("down", -32000);
      });
      return { s, back: () => chain.calls.set(allowanceRead(), read!) };
    };

    it.each<[string, Partial<Rent>, Partial<RentalListing>]>([
      ["another operator", { operator: SOMEBODY }, {}],
      ["another period", { index: 1, days: 30 }, {}],
      ["another period of as many days", { index: 2, days: 7 }, {}],
      ["another listing", {}, { id: "rental-2", signature: `0x${"cd".repeat(64)}1c` }],
    ])("should drop the new fee for %s, so its button can't send the first rent", async (_, over, list) => {
      const { s } = await feeMoved();
      s.adopt(rent(over, { periods, ...list }));
      await s.refresh();
      expect(s.snapshot().send).toBeNull();
      expect(await s.confirmFee()).toBe(false);
      expect(raws).toEqual([]);
    });

    it("should keep the new fee for the same rent the page builds again", async () => {
      const { s, back } = await feeMoved();
      s.adopt(rent({}, { periods }));
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved" });
      back();
      expect(await s.confirmFee()).toBe(true);
      expect(accepted(raws.at(-1)!).args![3]).toBe(7n);
    });
  });

  it("should free the dialog when the rent can't be estimated after its authorization and a read of the rent fails too", async () => {
    const isApproveCall = (call: unknown) => String((call as { data?: string }).data ?? "").startsWith(toFunctionSelector("approve(address,uint256)"));
    const s = store(rent());
    await s.refresh();
    chain.estimate = (call) => {
      if (isApproveCall(call)) return 46_000n;
      // Before it, the rent can go.
      if (allowance === 0n) return 400_000n;
      throw new RpcError("execution reverted", 3);
    };
    // Once the authorization is mined, the Rentals contract can't be read.
    const broadcast = chain.broadcast;
    chain.broadcast = (raw) => {
      const hash = broadcast(raw);
      if (isApprove(raw)) {
        chain.calls.set(`${RENTALS}:${toFunctionSelector((RENTALS_ABI as readonly { type: string; name?: string }[]).find((f) => f.type === "function" && f.name === "getRental") as never)}`, () => {
          throw new RpcError("down", -32000);
        });
      }
      return hash;
    };
    await s.confirm();
    expect(s.snapshot()).toMatchObject({ busy: false, mustStayOpen: false, send: { kind: "failed" } });
    expect(raws.map((raw) => (isApprove(raw) ? "approve" : "rent"))).toEqual(["approve"]);
  });

  it("should say the listing isn't valid any more when it expires while its authorization goes, before the rent is signed", async () => {
    const s = store(rent({}, { expiration: Number(chain.time + 600n) * 1000 }));
    await s.refresh();
    expect(s.snapshot().review).not.toBeNull();
    // The authorization takes an hour by the chain's clock, as the sender reads it.
    const broadcast = chain.broadcast;
    chain.broadcast = (raw) => {
      if (isApprove(raw)) clock += 3_600_000;
      return broadcast(raw);
    };
    await s.confirm();
    expect(s.snapshot().send).toMatchObject({ kind: "failed", cause: "listing-ended" });
    expect(raws.map((raw) => (isApprove(raw) ? "approve" : "rent"))).toEqual(["approve"]);
  });

  describe("when the account already rents the LAND some other way", () => {
    /** A rent of the first listing that the network never got: its record is all this browser knows. */
    const lose = async () => {
      allowance = 7n * PER_DAY;
      fate = "lost";
      const s = store(rent());
      await s.refresh();
      await s.confirm();
      expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" } });
      fate = "mined";
    };
    const told = async () => {
      owner = RENTALS;
      const s = store(rent());
      await s.refresh();
      return s.snapshot();
    };

    it("should say so, and not take an earlier, longer rental for this one", async () => {
      rental = { lessor: LESSOR, tenant: account, end: chain.time + 20n * DAY };
      expect(await told()).toMatchObject({ review: null, send: { kind: "failed", cause: "already-rented" } });
    });

    it("should not take one ending later than this rent could, though a lost one is out", async () => {
      await lose();
      indexes = [0n, 0n, 1n];
      rental = { lessor: LESSOR, tenant: account, end: chain.time + 20n * DAY };
      expect(await told()).toMatchObject({ send: { cause: "already-rented" } });
    });

    it("should not take one ending sooner than this rent could, though a lost one is out", async () => {
      await lose();
      const since = chain.time;
      later(3n * DAY);
      indexes = [0n, 0n, 1n];
      rental = { lessor: LESSOR, tenant: account, end: since + 5n * DAY };
      expect(await told()).toMatchObject({ send: { cause: "already-rented" } });
    });

    it("should not take one in the window while the signer's index hasn't moved", async () => {
      await lose();
      rental = { lessor: LESSOR, tenant: account, end: chain.time + 7n * DAY };
      expect(await told()).toMatchObject({ send: { cause: "already-rented" } });
    });

    it("should not take one for the rent the network turned down", async () => {
      allowance = 7n * PER_DAY;
      status = 0;
      const s = store(rent());
      await s.refresh();
      await s.confirm();
      expect(records.show(account).at(-1)).toMatchObject({ step: "buy", outcome: "reverted" });
      status = 1;
      indexes = [0n, 0n, 1n];
      rental = { lessor: LESSOR, tenant: account, end: chain.time + 7n * DAY };
      expect(await told()).toMatchObject({ send: { cause: "already-rented" } });
    });

    it("should not take one from another lessor", async () => {
      await lose();
      indexes = [0n, 0n, 1n];
      rental = { lessor: SOMEBODY, tenant: account, end: chain.time + 7n * DAY };
      expect(await told()).toMatchObject({ send: { cause: "already-rented" } });
    });
  });

  it("should review the period chosen while an earlier rent was on its way once the network lost that one, at its nonce", async () => {
    const TWO = [
      { minDays: 7, maxDays: 7, pricePerDay: PER_DAY.toString() },
      { minDays: 30, maxDays: 30, pricePerDay: (PER_DAY / 2n).toString() },
    ];
    allowance = 30n * PER_DAY;
    fate = "lost";
    const s = store(rent({}, { periods: TWO }));
    await s.refresh();
    const going = s.confirm();
    // Chosen on the page while the 7 days go out: what is on its way stays the 7 days.
    s.adopt(rent({ index: 1, days: 30 }, { periods: TWO }));
    await going;
    expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true, review: null });
    const sent = raws.filter((raw) => !isApprove(raw));
    expect(sent).toHaveLength(1);
    fate = "mined";
    // Try again.
    await s.refresh();
    expect(s.snapshot()).toMatchObject({ send: null, review: { price: 15n * PER_DAY, rent: { days: 30 } } });
    await s.confirm();
    const rents = raws.filter((raw) => !isApprove(raw));
    expect(rents).toHaveLength(2);
    expect(parseTransaction(rents[1]!).nonce).toBe(parseTransaction(rents[0]!).nonce);
    expect(s.snapshot()).toMatchObject({ done: { kind: "rented" } });
  });

  it("should not take for the new rent an earlier one of this page that comes back before the new one is sent", async () => {
    const TWO = [
      { minDays: 7, maxDays: 7, pricePerDay: PER_DAY.toString() },
      { minDays: 30, maxDays: 30, pricePerDay: (PER_DAY / 2n).toString() },
    ];
    allowance = 30n * PER_DAY;
    fate = "lost";
    const s = store(rent({}, { periods: TWO }));
    await s.refresh();
    await s.confirm();
    expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, sentHere: true, replaceable: true });
    s.adopt(rent({ index: 1, days: 30 }, { periods: TWO }));
    await until(() => s.snapshot().review?.rent?.days === 30);
    // The network has the 7 days after all.
    const first = records.show(account)[0]!.hash;
    chain.known.add(first);
    await s.confirm();
    expect(raws).toHaveLength(1);
    expect(s.snapshot()).toMatchObject({ send: { kind: "sending" }, txUrlHash: first, sentHere: false });
  });

  it("should show the step it follows, not another tab's older one at the same nonce, until one of the two is mined", async () => {
    const base = { purchase: rentKey(TEST_CHAIN, LAND, "7"), nonce: 5, maxFee: "1" };
    const older = { ...base, step: "buy" as const, attempt: "a", hash: `0x${"0a".repeat(32)}` as Hex, sentAt: clock - 1_000, signer: LESSOR, nonces: ["0", "0", "0"], days: "7", pinnedAt: chain.time.toString() };
    const newer = { ...base, step: "reset" as const, attempt: "b", hash: `0x${"0b".repeat(32)}` as Hex, sentAt: clock };
    records.write(account, [older, newer]);
    chain.known.add(newer.hash);
    const s = store(rent());
    s.start();
    await until(() => s.snapshot().send !== null);
    expect(s.snapshot()).toMatchObject({ txUrlHash: newer.hash, sentHere: false, send: { kind: "sending", steps: [{ step: "approve", state: "sent" }, { step: "rent", state: "waiting" }] } });
    // The older one is mined in its place.
    chain.receipts.set(older.hash, { status: 1, gasUsed: 1n, price: 1n, block: chain.block });
    await until(() => s.snapshot().done !== null);
    expect(s.snapshot()).toMatchObject({ txUrlHash: older.hash, done: { kind: "rented" } });
  });

  it("should keep the authorization that went, with its fee, when Try again over a rent the network lost ends in a refusal", async () => {
    allowance = 0n;
    const listing = rent({}, { expiration: Number(chain.time + 600n) * 1000 });
    const s = store(listing);
    await s.refresh();
    const broadcast = chain.broadcast;
    // The authorization is mined; the network never gets the rent.
    chain.broadcast = (raw) => {
      fate = isApprove(raw) ? "mined" : "lost";
      return broadcast(raw);
    };
    await s.confirm();
    chain.broadcast = broadcast;
    fate = "mined";
    expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
    clock += LOST_AFTER_MS;
    // The listing ended since: it can't be rented, and the authorization still cost its fee.
    later(3_600n);
    await s.refresh();
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "listing-ended", steps: [{ step: "approve", state: "confirmed", fee: expect.any(BigInt) }, { state: "waiting" }] });
  });

  it("should keep the authorization its reset cleared, with that fee, when Try again over a rent whose new authorization the network lost ends in a refusal", async () => {
    allowance = 1n;
    const listing = rent({}, { expiration: Number(chain.time + 600n) * 1000 });
    const s = store(listing);
    await s.refresh();
    const broadcast = chain.broadcast;
    let approvals = 0;
    // The reset is mined; the network never gets the authorization after it.
    chain.broadcast = (raw) => {
      fate = isApprove(raw) && approvals++ === 0 ? "mined" : "lost";
      return broadcast(raw);
    };
    await s.confirm();
    chain.broadcast = broadcast;
    fate = "mined";
    expect(approvals).toBe(2);
    expect(s.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
    clock += LOST_AFTER_MS;
    // The listing ended since: it can't be rented, and the reset still cost its fee.
    later(3_600n);
    await s.refresh();
    expect(s.snapshot().send).toMatchObject({ kind: "failed", reason: "rejected", cause: "listing-ended", steps: [{ step: "approve", state: "waiting", fee: expect.any(BigInt), cleared: true }, { step: "rent", state: "waiting" }] });
  });

  it("should put the try on an edited listing in the place of a lost rent of the first, at its nonce", async () => {
    allowance = 7n * PER_DAY;
    fate = "lost";
    const first = store(rent());
    await first.refresh();
    await first.confirm();
    expect(first.snapshot()).toMatchObject({ send: { kind: "unconfirmed" }, replaceable: true });
    clock += LOST_AFTER_MS;
    fate = "mined";
    // The lessor edits the price: the same nonces, a new signature.
    const edited = rent({}, { signature: `0x${"cd".repeat(64)}1c`, periods: [{ minDays: 7, maxDays: 7, pricePerDay: (PER_DAY / 2n).toString() }] });
    expect(purchaseKey(edited, TEST_CHAIN)).toBe(purchaseKey(rent(), TEST_CHAIN));
    const second = store(edited);
    await second.refresh();
    await second.confirm();
    const rents = raws.filter((raw) => !isApprove(raw));
    expect(rents).toHaveLength(2);
    expect(parseTransaction(rents[1]!).nonce).toBe(parseTransaction(rents[0]!).nonce);
    expect(second.snapshot()).toMatchObject({ done: { kind: "rented" } });
  });

  describe("should say why it can't be rented", () => {
    const why = async (purchase = rent()) => {
      const s = store(purchase);
      await s.refresh();
      return s.snapshot();
    };

    it("when somebody else rents it", async () => {
      rental = { lessor: LESSOR, tenant: SOMEBODY, end: chain.time + DAY };
      owner = RENTALS;
      expect(await why()).toMatchObject({ review: null, send: { cause: "sold" } });
    });

    it("when the Rentals contract holds it for another lessor", async () => {
      rental = { lessor: SOMEBODY, tenant: SOMEBODY, end: chain.time - DAY };
      owner = RENTALS;
      expect(await why()).toMatchObject({ review: null, send: { cause: "listing-ended" } });
    });

    it("when the lessor bumped its nonce", async () => {
      indexes = [0n, 0n, 1n];
      expect(await why()).toMatchObject({ review: null, send: { cause: "listing-ended" } });
    });

    it("when the listing expired, in seconds, by the chain's clock", async () => {
      expect(await why(rent({}, { expiration: Number(chain.time) * 1000 }))).toMatchObject({ review: null, send: { cause: "listing-ended" } });
    });

    it("when the lessor took back the Rentals contract's right to move it", async () => {
      lessorApproved = false;
      expect(await why()).toMatchObject({ review: null, send: { cause: "listing-ended" } });
    });

    it("when an Estate's parcels changed since its screen read them", async () => {
      const estate = rent({ fingerprint: FINGERPRINT, parcels: 2, item: { name: "Estate", kind: "Estate" } }, { contractAddress: ESTATE });
      size = 3n;
      expect(await why(estate)).toMatchObject({ review: null, send: { cause: "estate-changed" } });
    });

    it("when its lessor made the listing for another account, before anything is paid", async () => {
      expect(await why(rent({}, { target: SOMEBODY }))).toMatchObject({ review: null, send: { kind: "failed", reason: "rejected", cause: "reserved" } });
      expect(raws).toHaveLength(0);
    });
  });

  it("should review a listing its lessor made for this account", async () => {
    const s = store(rent({}, { target: account }));
    await s.refresh();
    expect(s.snapshot().review).toMatchObject({ spender: "the Rentals contract", steps: ["approve", "rent"] });
  });

  it("should refuse at its signing a rent whose listing expires that very second", async () => {
    const s = store(rent({}, { expiration: Number(chain.time + 3_600n) * 1000 }));
    await s.refresh();
    expect(s.snapshot().review).not.toBeNull();
    // The authorization takes exactly the hour the listing has left, by the chain's clock as the sender reads it.
    const broadcast = chain.broadcast;
    chain.broadcast = (raw) => {
      if (isApprove(raw)) clock += 3_600_000;
      return broadcast(raw);
    };
    await s.confirm();
    expect(s.snapshot().send).toMatchObject({ kind: "failed", cause: "listing-ended" });
    expect(raws.map((raw) => (isApprove(raw) ? "approve" : "rent"))).toEqual(["approve"]);
  });

  describe("the days a LAND's records give its rent", () => {
    const key = () => rentKey(TEST_CHAIN, LAND, "7");
    const at = (n: number, over: Record<string, unknown>) => ({ purchase: key(), step: "buy" as const, attempt: `a${n}`, hash: `0x${n.toString(16).padStart(64, "0")}` as Hex, nonce: n, maxFee: "1", sentAt: NOW + n, ...over });
    const kept = () => keptRent(account, { chainId: TEST_CHAIN, contractAddress: LAND, tokenId: "7" }, { name: "Parcel", kind: "LAND" }, records)?.days;
    const mined = { outcome: "success", block: "9", settledAt: NOW };

    it("should follow the newest rent still on its way, not an older one", () => {
      records.write(account, [at(1, { days: "7" }), at(2, { days: "30" })]);
      expect(kept()).toBe(30);
    });

    it.each([
      ["refused", { outcome: "refused" }],
      ["reverted", { outcome: "reverted", block: "9", settledAt: NOW }],
      ["put aside for another at its nonce", { outcome: "dropped", settledAt: NOW }],
    ])("should not take the days of a newer try the network %s", (_, ended) => {
      records.write(account, [at(1, { days: "7" }), at(2, { days: "30", ...ended })]);
      expect(kept()).toBe(7);
    });

    it("should say the rent that went through lasts the days of the one mined, though a newer one was sent", () => {
      records.write(account, [at(1, { days: "7", ...mined }), at(2, { days: "30" })]);
      expect(rentedDays(account, key(), records)).toBe(7);
    });

    it("should take the newest one mined, not one of an earlier rental of the LAND", () => {
      records.write(account, [at(1, { days: "1", ...mined }), at(2, { days: "7", ...mined })]);
      expect(rentedDays(account, key(), records)).toBe(7);
    });

    it("should take the one on its way when how it ended wasn't kept, and never a refused one", () => {
      records.write(account, [at(1, { days: "7" }), at(2, { days: "30", outcome: "refused" })]);
      expect(rentedDays(account, key(), records)).toBe(7);
    });

    it("should say nothing when no record gives days", () => {
      records.write(account, [at(1, { step: "approve" })]);
      expect(rentedDays(account, key(), records)).toBeNull();
    });
  });

  describe("what makes it another rent of the same LAND", () => {
    const estate = (over: Partial<Rent> = {}, list: Partial<RentalListing> = {}) =>
      rent({ fingerprint: FINGERPRINT, parcels: 2, item: { name: "Estate", kind: "Estate" }, ...over }, { contractAddress: ESTATE, ...list });

    it.each<[string, Rent, Rent]>([
      ["the Estate's fingerprint", estate(), estate({ fingerprint: `0x${"f1".repeat(32)}` as Hex })],
      ["the listing's signature", rent(), rent({}, { signature: `0x${"cd".repeat(64)}1c` })],
      ["the listing's nonces", rent(), rent({}, { nonces: ["0", "0", "1"] })],
    ])("should tell apart two rents that differ only in %s", (_, one, other) => {
      expect(rentTerms(one)).not.toBe(rentTerms(other));
    });

    it("should take an operator in capitals and in small letters for the same rent", () => {
      expect(rentTerms(rent({ operator: SOMEBODY.toUpperCase().replace("0X", "0x") }))).toBe(rentTerms(rent({ operator: SOMEBODY })));
    });

    it("should name the Rentals contract as what a rent followed from its records authorizes", () => {
      expect(spenderLabel({ kind: "kept", key: purchaseKey(rent(), TEST_CHAIN), item: { name: "Parcel", kind: "LAND" } })).toBe("the Rentals contract");
    });
  });

  describe("gas", () => {
    const estate = (parcels: number) => rent({ fingerprint: FINGERPRINT, parcels, item: { name: "Estate", kind: "Estate" } }, { contractAddress: ESTATE });
    beforeEach(() => {
      allowance = 7n * PER_DAY;
      size = 100n;
    });

    it("should send the estimate with its margin while that is under the cap for the Estate's size", async () => {
      chain.estimate = () => 610_000n;
      const s = store(estate(100));
      await s.refresh();
      await s.confirm();
      expect(parseTransaction(raws.at(-1)!).gas).toBe((610_000n * 120n + 99n) / 100n);
    });

    it("should send no more than the cap when the margin would go past it", async () => {
      chain.estimate = () => rentGasLimit(100n, "osaka") - 1_000n;
      const s = store(estate(100));
      await s.refresh();
      await s.confirm();
      expect(parseTransaction(raws.at(-1)!).gas).toBe(rentGasLimit(100n, "osaka"));
    });

    it("should offer the new gas, and not call the Estate too large, when a rent with no authorization takes more at the send under its cap", async () => {
      chain.estimate = () => 610_000n;
      const s = store(estate(100));
      await s.refresh();
      chain.estimate = () => 750_000n;
      expect(await s.confirm()).toBe(false);
      expect(s.snapshot().send).toMatchObject({ kind: "fee-moved", steps: [{ step: "rent", state: "waiting" }] });
      expect(raws).toEqual([]);
      expect(await s.confirmFee()).toBe(true);
      expect(parseTransaction(raws.at(-1)!).gas).toBe(rentGasLimit(100n, "osaka"));
    });

    describe("after MANA's authorization went through", () => {
      const isApproveCall = (call: unknown) => String((call as { data?: string }).data ?? "").startsWith(toFunctionSelector("approve(address,uint256)"));
      const sent = () => raws.map((raw) => (isApprove(raw) ? "approve" : "rent"));
      beforeEach(() => {
        allowance = 0n;
      });

      it.each<[string, number, bigint]>([
        ["an Estate of 100 parcels, its estimate just under its cap", 100, rentGasLimit(100n, "osaka") - 1_000n],
        ["an Estate of 2,001 parcels, at the gas measured on mainnet", 2_001, 5_010_008n],
        ["a LAND whose estimate takes more than the cap with its margin", 0, 470_000n],
      ])("should rent %s with the margin stopping at the cap, and no new fee to confirm", async (_, parcels, estimate) => {
        size = BigInt(parcels || 1);
        chain.estimate = (call) => (isApproveCall(call) ? 46_000n : estimate);
        const s = store(parcels ? estate(parcels) : rent());
        await s.refresh();
        await s.confirm();
        expect(s.snapshot()).toMatchObject({ done: { kind: "rented" }, send: null });
        expect(sent()).toEqual(["approve", "rent"]);
        expect(parseTransaction(raws[1]!).gas).toBe(rentGasLimit(BigInt(parcels), "osaka") < (estimate * 120n + 99n) / 100n ? rentGasLimit(BigInt(parcels), "osaka") : (estimate * 120n + 99n) / 100n);
      });

      it("should stop at an estimate past the Estate's cap, say it is too large, and keep the authorization", async () => {
        chain.estimate = (call) => (isApproveCall(call) ? 46_000n : allowance === 0n ? 600_000n : rentGasLimit(100n, "osaka") + 1n);
        const s = store(estate(100));
        await s.refresh();
        await s.confirm();
        expect(s.snapshot()).toMatchObject({ send: { kind: "failed", cause: "too-large" } });
        expect(sent()).toEqual(["approve"]);
        expect(allowance).toBe(7n * PER_DAY);
      });
    });

    it("should call an Estate larger than one transaction can check too large before its authorization, and review one at the bound", async () => {
      allowance = 0n;
      size = rentParcelsLimit("osaka") + 1n;
      const over = store(estate(Number(rentParcelsLimit("osaka")) + 1));
      await over.refresh();
      expect(over.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "too-large" } });
      expect(raws).toHaveLength(0);
      size = rentParcelsLimit("osaka");
      const at = store(estate(Number(rentParcelsLimit("osaka"))));
      await at.refresh();
      expect(at.snapshot().review).not.toBeNull();
      expect(rentGasLimit(rentParcelsLimit("osaka"), "osaka")).toBeLessThanOrEqual(TRANSACTION_GAS_LIMIT);
    });

    it("should call an Estate of 4,779 parcels too large before anything is paid once the chain runs Amsterdam's rules", async () => {
      allowance = 0n;
      size = 4_779n;
      const today = store(estate(4_779));
      await today.refresh();
      expect(today.snapshot().review).not.toBeNull();
      chain.rules = "amsterdam";
      // The sender reads the new rules by itself, on a review from before them.
      expect(await today.confirm()).toBe(false);
      const s = store(estate(4_779));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "too-large", steps: [] } });
      expect(raws).toHaveLength(0);
    });

    it("should rent a LAND under Amsterdam's rules, its authorization first", async () => {
      allowance = 0n;
      chain.rules = "amsterdam";
      chain.estimate = (call) => (call.data.startsWith(toFunctionSelector("approve(address,uint256)")) ? 129_561n : 1_292_583n);
      const s = store(rent());
      await s.refresh();
      expect(await s.confirm()).toBe(true);
      expect(raws.map((raw) => parseTransaction(raw).gas)).toEqual([155_474n, 1_551_100n]);
    });

    it("should bound a rent to the 16,777,216 gas one transaction may take, which is 6,490 parcels", () => {
      expect(TRANSACTION_GAS_LIMIT).toBe(16_777_216n);
      expect(rentParcelsLimit("osaka")).toBe(6_490n);
      expect(rentGasLimit(rentParcelsLimit("osaka"), "osaka")).toBeLessThanOrEqual(16_777_216n);
      expect(rentGasLimit(rentParcelsLimit("osaka") + 1n, "osaka")).toBeGreaterThan(16_777_216n);
    });

    it("should refuse a rent the network estimates above the cap for its size, with nothing sent", async () => {
      chain.estimate = () => rentGasLimit(100n, "osaka") + 1n;
      const s = store(estate(100));
      await s.refresh();
      expect(s.snapshot()).toMatchObject({ review: null, send: { kind: "failed", cause: "too-large" } });
      expect(raws).toHaveLength(0);
    });
  });
});
