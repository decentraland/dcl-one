// @vitest-environment jsdom
import "../test-setup";
import { getAddress, hashTypedData, recoverTypedDataAddress, type Hex } from "viem";
import { reviewAttempt } from "@shop/model/review";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setShopClient } from "@shop/api/document-client";
import type { ShopClient } from "@shop/api/shop";
import { ReportedTokenError } from "../market/lib/reported";

import type { RentalListing } from "@catalyst-api/market/RentalListing";
import { CHAIN } from "@shop/model/chain";
import { U256_MAX } from "@shop/model/decimal";
import { formatMana, type ManaWei } from "@shop/model/money";
import { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { AllowanceShortError, ensureAllowance, erc20Abi, resetUnconfirmedAllowancesForTests } from "@dcl/one-ui/apps/shop/land/evm";
import {
  canBeClaimed,
  canCreateANewRental,
  isLandLocked,
  isOwnedBy,
  maxPriceOfPeriods,
  PeriodOption,
  pricePerRent,
  rentalEndDate,
} from "@shop/land/rentalTerms";
import {
  acceptRentalListing,
  lookAtRental,
  claimAsset,
  generateECDSASignatureWithValidV,
  listingPeriods,
  NOT_TAKEN,
  removeRental,
  RentalInputError,
  RentalUnavailableError,
  rentalsAbi,
  rentalTypedData,
  upsertRental,
} from "./rentals";
import { resetSentForTests } from "@shop/market/lib/sent";
import { DAY_MS } from "@shop/land/rentalTerms";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { accountWallet } from "../market/lib/accountWallet";
import { fakeChain } from "../market/testing";
import { parcelResult } from "./fixtures";
import { fakeWallet, pollCountedWait, rentableReads, stubClient } from "./testkit";
import { txOutcome } from "./txText";

const readEstateAsShown = vi.hoisted(() => vi.fn());
vi.mock("@shop/land/estate", async (original) => ({ ...(await original<object>()), readEstateAsShown }));

// What a test left confirming is no other test's.
afterEach(resetUnconfirmedAllowancesForTests);

const MAINNET = LAND_NETWORKS[CHAIN.ETHEREUM]!;
const LESSOR = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a";
const TENANT = "0x00000000000000000000000000000000000000aa";
const DAY = 86_400_000;

function listing(over: Partial<RentalListing> = {}): RentalListing {
  return {
    id: "rental-1",
    nftId: `${MAINNET.land}-42`,
    category: "parcel",
    searchText: "12,-4",
    network: "ETHEREUM",
    chainId: 1,
    expiration: 1893456000000,
    signature: `0x${"ab".repeat(64)}1c`,
    nonces: ["0", "0", "0"],
    tokenId: "42",
    contractAddress: MAINNET.land,
    rentalContractAddress: MAINNET.rentals,
    lessor: LESSOR,
    tenant: null,
    status: "open",
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    periods: [
      { minDays: 7, maxDays: 7, pricePerDay: "2000000000000000000" },
      { minDays: 30, maxDays: 30, pricePerDay: "1000000000000000000" },
    ],
    target: "0x0000000000000000000000000000000000000000",
    rentedDays: null,
    ...over,
  };
}

describe("the signed rental listing", () => {
  const vector = {
    signer: LESSOR,
    contractAddress: MAINNET.land,
    tokenId: "42",
    expiration: 1893456000 * 1000,
    nonces: ["0", "0", "0"],
    periods: [{ minDays: 1, maxDays: 30, pricePerDay: "1000000000000000000" }],
  };
  const signature = "0xab333677b5572585e44bc94d70e60eef3468f9c08c896f44deb920a00599be71531f4a7bbbcff3d06de00a0c399ed09eeb342fb80a2eb898e887568c54ae20071c" as Hex;

  it("hashes to the digest the v2 signatures server verifies (src/signatures/signature.rs digest_matches_captured_vector)", () => {
    const { types, ...typed } = rentalTypedData(1, vector);
    const { EIP712Domain: _domain, ...listingTypes } = types;
    expect(hashTypedData({ ...typed, types: listingTypes } as never)).toBe("0xd6c00455cf6c7c140ed004ba43dcb049b121ea69c690043c69431815343cbc82");
  });

  it("recovers the lessor from the captured signature", async () => {
    const { types, ...typed } = rentalTypedData(1, vector);
    const { EIP712Domain: _domain, ...listingTypes } = types;
    const signer = await recoverTypedDataAddress({ ...typed, types: listingTypes, signature } as never);
    expect(signer.toLowerCase()).toBe(LESSOR);
  });

  it("repairs a v of 0/1 to 27/28 and keeps a valid one", () => {
    expect(generateECDSASignatureWithValidV(`0x${"ab".repeat(64)}00`)).toBe(`0x${"ab".repeat(64)}1b`);
    expect(generateECDSASignatureWithValidV(`0x${"ab".repeat(64)}01`)).toBe(`0x${"ab".repeat(64)}1c`);
    expect(generateECDSASignatureWithValidV(`0x${"ab".repeat(64)}1c`)).toBe(`0x${"ab".repeat(64)}1c`);
  });
});

describe("rental periods and prices (MANA only)", () => {
  it("publishes one fixed period per option at one exact price, sorted by days", () => {
    expect(listingPeriods("12.5", [PeriodOption.ONE_MONTH, PeriodOption.ONE_WEEK])).toEqual([
      { minDays: 7, maxDays: 7, pricePerDay: "12500000000000000000" },
      { minDays: 30, maxDays: 30, pricePerDay: "12500000000000000000" },
    ]);
  });

  it("refuses a price under 1 MANA, a bad price and no periods", () => {
    expect(() => listingPeriods("0.5", [PeriodOption.ONE_DAY])).toThrow("cannot be less than 1 MANA");
    expect(() => listingPeriods("0", [PeriodOption.ONE_DAY])).toThrow("cannot be less than 1 MANA");
    for (const bad of ["abc", "1,5", "-5", "9".repeat(80)]) expect(() => listingPeriods(bad, [PeriodOption.ONE_DAY]), bad).toThrow(RentalInputError);
    // The longest period's total is what has to fit the contract, wherever it is in the list.
    const most = U256_MAX / 30n;
    for (const periods of [[PeriodOption.ONE_WEEK, PeriodOption.ONE_MONTH], [PeriodOption.ONE_MONTH, PeriodOption.ONE_WEEK]]) {
      expect(listingPeriods(formatMana(most as ManaWei), periods).map((p) => p.pricePerDay)).toEqual([most.toString(), most.toString()]);
      expect(() => listingPeriods(formatMana((most + 1n) as ManaWei), periods)).toThrow("This amount is too large.");
    }
    expect(listingPeriods(formatMana((most + 1n) as ManaWei), [PeriodOption.ONE_WEEK])).toHaveLength(1);
    // Never rounded to an amount it isn't.
    expect(() => listingPeriods("1.9999999999999999999", [PeriodOption.ONE_DAY])).toThrow("MANA has up to 18 decimals.");
    expect(() => listingPeriods("5", [])).toThrow("at least one rent period");
  });

  it("prices a period as price per day times its days, exactly", () => {
    expect(pricePerRent({ minDays: 30, maxDays: 30, pricePerDay: "1000000000000000001" })).toBe(30000000000000000030n);
    expect(maxPriceOfPeriods(listing())).toBe("2000000000000000000");
  });
});

describe("rental state", () => {
  const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", owner: MAINNET.rentals };
  const started = Date.UTC(2026, 0, 1);

  it("ends a started rental after its rented days", () => {
    const r = listing({ status: "executed", startedAt: started, rentedDays: 30, tenant: TENANT });
    expect(rentalEndDate(r)?.getTime()).toBe(started + 30 * DAY);
    expect(rentalEndDate(listing())).toBeNull();
  });

  it("lets the lessor claim only after the rental ended, or while the contract still holds an open listing's LAND", () => {
    const executed = listing({ status: "executed", startedAt: started, rentedDays: 30, tenant: TENANT });
    expect(canBeClaimed(LESSOR, executed, asset, started + 29 * DAY)).toBe(false);
    expect(canBeClaimed(LESSOR, executed, asset, started + 30 * DAY)).toBe(true);
    expect(canBeClaimed(LESSOR, listing({ status: "cancelled" }), asset)).toBe(true);
    expect(canBeClaimed(LESSOR, listing({ status: "open" }), { ...asset, owner: LESSOR })).toBe(false);
  });

  it("locks the LAND while rented or waiting to be claimed", () => {
    const executed = listing({ status: "executed", startedAt: started, rentedDays: 30, tenant: TENANT });
    expect(isLandLocked(LESSOR, executed, asset, started + DAY)).toBe(true);
    expect(isLandLocked(LESSOR, listing(), { ...asset, owner: LESSOR })).toBe(false);
  });

  it("treats the lessor as the owner while the Rentals contract holds the LAND", () => {
    expect(isOwnedBy(asset, LESSOR, listing())).toBe(true);
    expect(isOwnedBy(asset, TENANT, listing())).toBe(false);
    expect(isOwnedBy({ ...asset, owner: LESSOR }, LESSOR)).toBe(true);
  });

  it("allows a new listing when none exists, after a cancel, or after the rental ended", () => {
    expect(canCreateANewRental(null)).toBe(true);
    expect(canCreateANewRental(listing({ status: "cancelled" }))).toBe(true);
    expect(canCreateANewRental(listing())).toBe(false);
  });
});

const nonceReads = [
  { abi: rentalsAbi, name: "getContractIndex", answer: () => 3n },
  { abi: rentalsAbi, name: "getSignerIndex", answer: () => 4n },
  { abi: rentalsAbi, name: "getAssetIndex", answer: () => 5n },
];

describe("UPSERT_RENTAL: sign and post a listing", () => {
  it("signs the listing with the on-chain nonces and posts it to /shop-api/v1/rentals-listings", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, reads: nonceReads, signature: `0x${"22".repeat(64)}00` });
    const client = stubClient({ "POST /shop-api/v1/rentals-listings": { body: { ok: true, data: listing({ id: "new" }) } } });
    const expiresAt = Date.now() + 30 * DAY;
    const created = await upsertRental({ review: reviewAttempt(),
      provider: wallet,
      account: LESSOR,
      asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
      pricePerDay: "3",
      periods: [PeriodOption.ONE_WEEK],
      expiresAt,
      client,
    });
    expect(created.id).toBe("new");
    const typed = wallet.signed[0] as ReturnType<typeof rentalTypedData>;
    expect(typed.domain).toEqual({ name: "Rentals", version: "1", chainId: 1, verifyingContract: MAINNET.rentals });
    expect(typed.message.indexes).toEqual(["3", "4", "5"]);
    const body = JSON.parse(client.requests[0]!.body!);
    expect(body).toMatchObject({
      network: "ETHEREUM",
      chainId: 1,
      expiration: expiresAt,
      nonces: ["3", "4", "5"],
      periods: [{ minDays: 7, maxDays: 7, pricePerDay: "3000000000000000000" }],
      rentalContractAddress: MAINNET.rentals,
      target: "0x0000000000000000000000000000000000000000",
    });
    expect(body.signature.endsWith("1b")).toBe(true);
    expect(client.requests[0]!.signed).toBe(true);
  });

  it("refuses to sign from the wrong network instead of switching it", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 137, reads: nonceReads });
    await expect(
      upsertRental({ review: reviewAttempt(),
        provider: wallet,
        account: LESSOR,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
        pricePerDay: "3",
        periods: [PeriodOption.ONE_WEEK],
        expiresAt: Date.now() + DAY,
        client: stubClient({}),
      }),
    ).rejects.toBeInstanceOf(WrongNetworkError);
    expect(wallet.calls).not.toContain("wallet_switchEthereumChain");
  });

  it("asks nothing of a wallet that is on another account than the one that confirmed the listing", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: nonceReads });
    const client = stubClient({});
    await expect(
      upsertRental({ review: reviewAttempt(),
        provider: wallet,
        account: LESSOR,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
        pricePerDay: "3",
        periods: [PeriodOption.ONE_DAY],
        expiresAt: Date.now() + DAY,
        client,
      }),
    ).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    expect(wallet.signed).toEqual([]);
    expect(client.requests).toEqual([]);
  });

  it("asks nothing of a wallet that moved to another account while the listing's nonces were read", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, reads: nonceReads });
    const answer = wallet.request.bind(wallet);
    let read = 0;
    wallet.request = async (args) => {
      if (args.method === "eth_call") read++;
      return args.method === "eth_accounts" && read > 0 ? [TENANT] : answer(args);
    };
    const client = stubClient({});
    await expect(
      upsertRental({ review: reviewAttempt(),
        provider: wallet,
        account: LESSOR,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
        pricePerDay: "3",
        periods: [PeriodOption.ONE_DAY],
        expiresAt: Date.now() + DAY,
        client,
      }),
    ).rejects.toMatchObject({ name: "WalletAccountChangedError" });
    expect(read).toBeGreaterThan(0);
    expect(wallet.signed).toEqual([]);
    expect(client.requests).toEqual([]);
  });

  it("signs for the account however its address is written", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, reads: nonceReads, signature: `0x${"22".repeat(64)}00` });
    const client = stubClient({ "POST /shop-api/v1/rentals-listings": { body: { ok: true, data: listing({ id: "new" }) } } });
    const account = getAddress(LESSOR);
    expect(account).not.toBe(LESSOR);
    await upsertRental({ review: reviewAttempt(),
      provider: wallet,
      account,
      asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
      pricePerDay: "3",
      periods: [PeriodOption.ONE_DAY],
      expiresAt: Date.now() + DAY,
      client,
    });
    expect(wallet.signed).toHaveLength(1);
  });

  it("surfaces the server's refusal", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, reads: nonceReads });
    const client = stubClient({
      "POST /shop-api/v1/rentals-listings": { status: 409, body: { ok: false, error: "There is already an open rental listing for the asset" } },
    });
    await expect(
      upsertRental({ review: reviewAttempt(),
        provider: wallet,
        account: LESSOR,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" },
        pricePerDay: "3",
        periods: [PeriodOption.ONE_DAY],
        expiresAt: Date.now() + DAY,
        client,
      }),
    ).rejects.toThrow("There is already an open rental listing for the asset");
  });
});

describe("ACCEPT_RENTAL_LISTING: rent with MANA", () => {
  const poll = { retries: 2, delayMs: 0 };
  const wait = pollCountedWait(50);
  const readerOf = (wallet: ReturnType<typeof fakeWallet>) => ({ chainId: 1, call: (to: string, data: Hex) => wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<Hex> });

  it("approves exactly the rent when the allowance is short, then accepts the chosen period and waits for the index", async () => {
    const wallet = fakeWallet({
      account: TENANT,
      chainId: 1,
      reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing())],
      writes: [rentalsAbi],
    });
    const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "executed", tenant: TENANT }) } } });
    const stages: string[] = [];
    const out = await acceptRentalListing({ review: reviewAttempt(),
      provider: wallet,
      account: TENANT,
      asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
      rental: listing(),
      periodIndex: 1,
      operator: TENANT,
      agreedWei: 30n * 10n ** 18n,
      client,
      reader: readerOf(wallet),
      poll,
      wait,
      onStage: (s) => stages.push(s),
    });
    expect(out.rental.status).toBe("executed");
    expect(wallet.sent.map((t) => t.fn)).toEqual(["approve", "acceptListing"]);
    expect(wallet.sent[0]).toMatchObject({ to: MAINNET.mana, args: [MAINNET.rentals, 30n * 10n ** 18n] });
    const [tuple, operator, index, days, fingerprint] = wallet.sent[1]!.args as [Record<string, unknown>, string, bigint, bigint, string];
    expect(wallet.sent[1]!.to).toBe(MAINNET.rentals);
    expect(tuple).toMatchObject({ signer: LESSOR, tokenId: 42n, expiration: 1893456000n, indexes: [0n, 0n, 0n], maxDays: [7n, 30n] });
    expect([operator.toLowerCase(), index, days, fingerprint]).toEqual([TENANT, 1n, 30n, `0x${"00".repeat(32)}`]);
    expect(stages).toEqual(["checking", "awaiting-approval", "approving", "awaiting-confirmation", "confirming", "indexing"]);
  });

  describe("stopped before the rental, for the tenant to press Rent", () => {
    const input = (wallet: ReturnType<typeof fakeWallet>, client = stubClient({})) =>
      ({ review: reviewAttempt(), provider: wallet, account: TENANT, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" }, rental: listing(), periodIndex: 1, operator: TENANT, agreedWei: 30n * 10n ** 18n, client, reader: readerOf(wallet), poll, wait }) as const;

    it("approves exactly the rent and stops once it confirmed, with no rental asked for", async () => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing())], writes: [erc20Abi, rentalsAbi] });
      const stages: string[] = [];
      const out = await acceptRentalListing({ ...input(wallet), stopBeforeRent: true, onStage: (s) => stages.push(s) });
      expect(out).toEqual({ stopped: true, approval: expect.stringMatching(/^0x/) });
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
      expect(wallet.sent[0]).toMatchObject({ to: MAINNET.mana, args: [MAINNET.rentals, 30n * 10n ** 18n] });
      expect(stages).toEqual(["checking", "awaiting-approval", "approving"]);
    });

    it("asks for nothing when the allowance already covers the rent, and the full call then rents", async () => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(listing())], writes: [erc20Abi, rentalsAbi] });
      expect(await acceptRentalListing({ ...input(wallet), stopBeforeRent: true })).toEqual({ stopped: true, approval: null });
      expect(wallet.sent).toHaveLength(0);
      const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "executed", tenant: TENANT }) } } });
      const out = await acceptRentalListing(input(wallet, client));
      expect(out.rental.status).toBe("executed");
      expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]);
    });

    it.each([
      ["none", 0n],
      ["less than the rent", 30n * 10n ** 18n - 1n],
    ])("with rentOnly asks for no approval when the allowance is %s: it stops there", async (_what, allowance) => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowance }, ...rentableReads(listing())], writes: [erc20Abi, rentalsAbi] });
      await expect(acceptRentalListing({ ...input(wallet), rentOnly: true })).rejects.toBeInstanceOf(AllowanceShortError);
      expect(wallet.sent).toEqual([]);
    });

    it("refuses after the approval, in the words that say the authorization stays, when the LAND can't be rented any more", async () => {
      let takes = true;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing(), { every: () => takes })], writes: [erc20Abi, rentalsAbi] });
      const out = acceptRentalListing({ ...input(wallet), stopBeforeRent: true, onStage: (s) => s === "approving" && (takes = false) }).catch((e: unknown) => e);
      expect(await out).toBeInstanceOf(RentalUnavailableError);
      expect(String((await out as Error).message)).toMatch(/The rental wasn't sent, and your MANA authorization stays\.$/);
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it("says the listing expired, and that the authorization stays, when it expired while the approval confirmed", async () => {
      let clock = Date.now();
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing())], writes: [erc20Abi, rentalsAbi] });
      const rental = listing({ expiration: clock + 60_000 });
      const out = acceptRentalListing({ ...input(wallet), rental, stopBeforeRent: true, now: () => clock, onStage: (s) => s === "approving" && (clock += 120_000) }).catch((e: unknown) => e);
      expect(await out).toBeInstanceOf(RentalUnavailableError);
      expect(String(((await out) as Error).message)).toBe("This listing expired, so it can't be rented any more. The rental wasn't sent, and your MANA authorization stays.");
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it("says the authorization stays when what stops the rental comes after an approval of an earlier call", async () => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(listing(), { every: false })], writes: [erc20Abi, rentalsAbi] });
      const out = acceptRentalListing({ ...input(wallet), approvedBefore: true }).catch((e: unknown) => e);
      expect(String(((await out) as Error).message)).toBe(`${NOT_TAKEN} The rental wasn't sent, and your MANA authorization stays.`);
      const lapsed = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(listing())], writes: [erc20Abi, rentalsAbi] });
      let clock = Date.now();
      const rental = listing({ expiration: clock + 60_000 });
      const refused = acceptRentalListing({ ...input(lapsed), rental, approvedBefore: true, now: () => clock, onStage: (s) => s === "awaiting-confirmation" && (clock += 120_000) }).catch((e: unknown) => e);
      expect(String(((await refused) as Error).message)).toBe("This listing expired, so it can't be rented any more. The rental wasn't sent, and your MANA authorization stays.");
      expect(lapsed.sent).toHaveLength(0);
    });
  });

  describe("of a LAND the Rentals contract may not be able to take", () => {
    const rent = (held: Parameters<typeof rentableReads>[1], allowance = 10n ** 30n, onStage: (stage: string, wallet: ReturnType<typeof fakeWallet>) => void = () => {}) => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowance }, ...rentableReads(listing(), held)], writes: [erc20Abi, rentalsAbi] });
      const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "executed" }) } } });
      const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
      const done = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental: listing(), periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client, poll, wait, onStage: (s) => onStage(s, wallet) });
      return { wallet, done };
    };

    it.each([
      ["its owner never let it", { every: false }],
      ["another contract is the one let", { every: false, approved: MAINNET.estate }],
      ["the lessor sold it, whatever they let before", { owner: TENANT }],
    ])("asks the wallet for nothing when %s", async (_why, held) => {
      const { wallet, done } = rent(held, 0n);
      const failed = await done.catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(RentalUnavailableError);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "The Rentals contract can't take this LAND from its owner, so it can't be rented right now. Nothing was sent." });
      expect(wallet.sent).toEqual([]);
    });

    it.each([
      ["its owner let that one alone", { every: false, approved: MAINNET.rentals }],
      ["it holds the LAND since an earlier rental", { owner: MAINNET.rentals, every: false }],
    ])("rents it when %s", async (_why, held) => {
      const { wallet, done } = rent(held);
      await done;
      expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]);
    });

    it("asks the wallet for no MANA approval of a LAND reported as stolen, and offers no other try", async () => {
      setShopClient({ market: { reportedToken: async () => ({ ok: true, data: { reported: true } }) } } as unknown as ShopClient);
      onTestFinished(() => setShopClient(null));
      const { wallet, done } = rent({}, 0n);
      const failed = await done.catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(ReportedTokenError);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This item was reported as stolen, so this can't be completed." });
      expect(wallet.sent).toEqual([]);
    });

    it("sends no rental when its owner takes the permission back while the approval is on its way", async () => {
      let every = true;
      const wallet = fakeWallet({
        account: TENANT,
        chainId: 1,
        reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing(), { every: () => every })],
        writes: [erc20Abi, rentalsAbi],
      });
      const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
      const done = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental: listing(), periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client: stubClient({}), poll, wait, onStage: (s) => s === "approving" && (every = false) });
      await expect(done).rejects.toThrow("The rental wasn't sent, and your MANA authorization stays.");
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it("clears a short allowance before it approves the rent", async () => {
      const stages: string[] = [];
      const { wallet, done } = rent({}, 3n * 10n ** 18n, (s) => stages.push(s));
      await done;
      expect(wallet.sent.map((t) => [t.fn, t.fn === "approve" ? t.args[1] : null])).toEqual([["approve", 0n], ["approve", 14n * 10n ** 18n], ["acceptListing", null]]);
      expect(stages).toEqual(["checking", "clearing", "awaiting-approval", "approving", "awaiting-confirmation", "confirming", "indexing"]);
    });

    it.each([
      ["its lessor removed it", ["0", "0", "1"]],
      ["its lessor cancelled every listing they signed", ["0", "1", "0"]],
      ["the Rentals contract no longer takes listings signed before", ["1", "0", "0"]],
    ])("asks the wallet for nothing when %s", async (_why, nonces) => {
      const { wallet, done } = rent({ nonces: () => nonces }, 0n);
      const failed = await done.catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(RentalUnavailableError);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing isn't valid any more, so it can't be rented. Nothing was sent." });
      expect(wallet.sent).toEqual([]);
    });

    it("sends no rental when its lessor removes it while the approval is on its way", async () => {
      let nonces = ["0", "0", "0"];
      const { wallet, done } = rent({ nonces: () => nonces }, 0n, (s) => void (s === "approving" && (nonces = ["0", "0", "1"])));
      const failed = await done.catch((e: unknown) => e);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing isn't valid any more, so it can't be rented. The rental wasn't sent, and your MANA authorization stays." });
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it("asks for no new approval when its owner takes the permission back once the allowance was cleared", async () => {
      let every = true;
      const { wallet, done } = rent({ every: () => every }, 3n * 10n ** 18n, (s) => void (s === "awaiting-approval" && (every = false)));
      const failed = await done.catch((e: unknown) => e);
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
      expect(failed).toMatchObject({ name: "AllowanceClearedError", cause: expect.any(RentalUnavailableError) });
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: true, text: "Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent." });
    });

    it("says both that the allowance was cleared and that the LAND was reported since, and offers no other try", async () => {
      onTestFinished(() => setShopClient(null));
      const { wallet, done } = rent({}, 3n * 10n ** 18n, (s) => void (s === "awaiting-approval" && setShopClient({ market: { reportedToken: async () => ({ ok: true, data: { reported: true } }) } } as unknown as ShopClient)));
      const failed = await done.catch((e: unknown) => e);
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent. This item was reported as stolen, so this can't be completed." });
    });

    it("says that the allowance was cleared when the wallet then declines the new one", async () => {
      const { wallet, done } = rent({}, 3n * 10n ** 18n, (s, w) => void (s === "awaiting-approval" && w.reject.add("eth_sendTransaction")));
      const failed = await done.catch((e: unknown) => e);
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
      expect(failed).toMatchObject({ name: "AllowanceClearedError" });
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: true, text: "Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent." });
    });
  });

  describe("of an Estate", () => {
    const FP = `0x${"ef".repeat(32)}`;
    const PARCELS = [{ x: 12, y: -4 }, { x: 13, y: -4 }];
    beforeEach(() => void readEstateAsShown.mockReset().mockResolvedValue({ fingerprint: FP, asShown: true }));

    const rent = (allowance: bigint, parcels?: typeof PARCELS) => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowance }, ...rentableReads(listing({ contractAddress: MAINNET.estate, tokenId: "9" }))], writes: [erc20Abi, rentalsAbi] });
      const reader = readerOf(wallet);
      const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/r": { body: { ok: true, data: listing({ status: "executed" }) } } });
      const asset = { chainId: 1, contractAddress: MAINNET.estate, tokenId: "9", openRentalId: "r" };
      const done = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental: listing({ contractAddress: MAINNET.estate, tokenId: "9" }), periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, parcels, reader, client, poll, wait });
      return { wallet, done };
    };

    it("skips the approval when the allowance covers it, and binds it to the fingerprint of the parcels on the page", async () => {
      const { wallet, done } = rent(10n ** 30n, PARCELS);
      await done;
      expect(wallet.sent.map((t) => t.fn)).toEqual(["acceptListing"]);
      expect((wallet.sent[0]!.args as unknown[])[4]).toBe(FP);
      expect(readEstateAsShown).toHaveBeenCalledWith(expect.anything(), MAINNET.estate, "9", PARCELS);
    });

    it.each([
      ["its parcels aren't the ones on the page", PARCELS, "This Estate's parcels changed"],
      ["it has none", [], "This Estate has no parcels"],
      ["the page doesn't say which it has", undefined, "This Estate has no parcels"],
    ])("asks the wallet for nothing when %s", async (_why, parcels, says) => {
      readEstateAsShown.mockResolvedValue({ fingerprint: FP, asShown: false });
      const { wallet, done } = rent(0n, parcels);
      await expect(done).rejects.toThrow(says);
      expect(wallet.sent).toEqual([]);
    });

    it("asks for no approval when they change before its prompt", async () => {
      readEstateAsShown.mockResolvedValueOnce({ fingerprint: FP, asShown: true }).mockResolvedValue({ fingerprint: FP, asShown: false });
      const { wallet, done } = rent(0n, PARCELS);
      await expect(done).rejects.toThrow("This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was sent.");
      expect(wallet.sent).toEqual([]);
    });

    it("sends no rental when they change while the approval is on its way", async () => {
      // As shown before the allowance is asked for and right before its prompt, then changed.
      const shown = { fingerprint: FP, asShown: true };
      readEstateAsShown.mockResolvedValueOnce(shown).mockResolvedValueOnce(shown).mockResolvedValue({ fingerprint: FP, asShown: false });
      const { wallet, done } = rent(0n, PARCELS);
      await expect(done).rejects.toThrow("The rental wasn't sent, and your MANA authorization stays.");
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });
  });

  it("asks the wallet for nothing more once the listing expired while it waited behind another approval", async () => {
    let allowed = 0n;
    let clock = 1_000;
    const rental = listing({ expiration: 2_000 });
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
    let release = () => {};
    const receiptHeld = new Promise<void>((resolve) => (release = resolve));
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      // The first approval's receipt comes late; by then the second listing has expired.
      if (args.method === "eth_getTransactionReceipt" && wallet.sent.length === 1) await receiptHeld;
      const answer = await request(args);
      if (args.method === "eth_sendTransaction") allowed = 7n * 10n ** 18n;
      return answer;
    };
    const first = ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 7n * 10n ** 18n, review: reviewAttempt(), wait });
    const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
    const second = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental, periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client: stubClient({}), poll, wait, now: () => clock });
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(1));
    clock = 3_000;
    release();
    await first;
    const failed = await second.catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RentalUnavailableError);
    expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing expired, so it can't be rented any more. Nothing was sent." });
    // Only the first rental's approval: no clearing, no new approval and no rental for the expired one.
    expect(wallet.sent.map((t) => [t.fn, t.args[1]])).toEqual([["approve", 7n * 10n ** 18n]]);
  });

  it("asks the wallet for nothing once its owner took the permission back while it waited behind another approval", async () => {
    let allowed = 0n;
    let permitted = true;
    let checks = 0;
    const rental = listing();
    const every = () => {
      checks++;
      return permitted;
    };
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }, ...rentableReads(rental, { every })], writes: [erc20Abi, rentalsAbi] });
    let release = () => {};
    const receiptHeld = new Promise<void>((resolve) => (release = resolve));
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      // The first approval's receipt comes late; by then the lessor took the permission back.
      if (args.method === "eth_getTransactionReceipt" && wallet.sent.length === 1) await receiptHeld;
      const answer = await request(args);
      if (args.method === "eth_sendTransaction") allowed = 7n * 10n ** 18n;
      return answer;
    };
    const first = ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 7n * 10n ** 18n, review: reviewAttempt(), wait });
    const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
    const second = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental, periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client: stubClient({}), poll, wait });
    // The second rental found the LAND rentable and waits for its turn.
    await vi.waitFor(() => expect([wallet.sent.length, checks]).toEqual([1, 1]));
    permitted = false;
    release();
    await first;
    const failed = await second.catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RentalUnavailableError);
    expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "The Rentals contract can't take this LAND from its owner, so it can't be rented right now. Nothing was sent." });
    // Only the first rental's approval: neither the clearing of its 7 MANA nor the 14 the second one would need.
    expect(wallet.sent.map((t) => [t.fn, t.args[1]])).toEqual([["approve", 7n * 10n ** 18n]]);
  });

  it("asks the wallet for nothing once its lessor cancelled it while it waited behind another approval", async () => {
    let allowed = 0n;
    let nonces: readonly string[] = ["0", "0", "0"];
    let reads = 0;
    const rental = listing();
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }, ...rentableReads(rental, { nonces: () => (reads++, nonces) })], writes: [erc20Abi, rentalsAbi] });
    let release = () => {};
    const receiptHeld = new Promise<void>((resolve) => (release = resolve));
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      // The first approval's receipt comes late; by then the lessor removed the listing, which bumps its LAND's index.
      if (args.method === "eth_getTransactionReceipt" && wallet.sent.length === 1) await receiptHeld;
      const answer = await request(args);
      if (args.method === "eth_sendTransaction") allowed = 7n * 10n ** 18n;
      return answer;
    };
    const first = ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 7n * 10n ** 18n, review: reviewAttempt(), wait });
    const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
    const second = acceptRentalListing({ review: reviewAttempt(), provider: wallet, account: TENANT, asset, rental, periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client: stubClient({}), poll, wait });
    // The second rental read the listing's three nonces as signed and waits for its turn.
    await vi.waitFor(() => expect([wallet.sent.length, reads]).toEqual([1, 3]));
    nonces = ["0", "0", "1"];
    release();
    await first;
    const failed = await second.catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RentalUnavailableError);
    expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing isn't valid any more, so it can't be rented. Nothing was sent." });
    // Only the first rental's approval: no clearing, no new approval and no rental with the cancelled listing.
    expect(wallet.sent.map((t) => [t.fn, t.args[1]])).toEqual([["approve", 7n * 10n ** 18n]]);
  });

  describe("of a listing that expires on the way", () => {
    const asset = { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" };
    const rental = listing({ expiration: 2_000 });
    const rent = (wallet: ReturnType<typeof fakeWallet>, now: () => number, review = reviewAttempt()) =>
      acceptRentalListing({ review, provider: wallet, account: TENANT, asset, rental, periodIndex: 0, operator: TENANT, agreedWei: 14n * 10n ** 18n, reader: readerOf(wallet), client: stubClient({}), poll, wait, now }).catch((e: unknown) => e);

    it("says the approval stays when it expires after the approval landed, and sends no rental", async () => {
      let clock = 1_000;
      let allowed = 0n;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") {
          allowed = 10n ** 30n;
          clock = 3_000;
        }
        return answer;
      };
      const failed = await rent(wallet, () => clock);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing expired, so it can't be rented any more. The rental wasn't sent, and your MANA authorization stays." });
      expect(wallet.sent.map((t) => t.fn)).toEqual(["approve"]);
    });

    it.each<[string, bigint, number, string]>([
      ["the rental, once the approval landed", 0n, 2, "This listing expired, so it can't be rented any more. The rental wasn't sent, and your MANA authorization stays."],
      ["the rental, with MANA approved before", 10n ** 30n, 1, "This listing expired, so it can't be rented any more. The rental wasn't sent."],
      ["the approval", 0n, 1, "This listing expired, so it can't be rented any more. Nothing was sent."],
    ])("says so when it expires as the wallet says its account for %s", async (_what, held, nth, text) => {
      let clock = 1_000;
      let allowed = held;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const request = wallet.request.bind(wallet);
      let sends = 0;
      let reading = false;
      const inner = {
        request: async (args: Parameters<typeof request>[0]) => {
          if (reading && args.method === "eth_accounts") clock = 3_000;
          const answer = await request(args);
          if (args.method === "eth_sendTransaction") allowed = 10n ** 30n;
          return answer;
        },
      };
      const guarded = accountWallet(inner as Eip1193Provider, TENANT);
      wallet.request = (args) => {
        reading = args.method === "eth_sendTransaction" && ++sends === nth;
        return guarded.request(args);
      };
      const failed = await rent(wallet, () => clock);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text });
      expect(wallet.sent.map((t) => t.fn)).toEqual(nth === 2 ? ["approve"] : []);
    });

    it("keeps the expiry inside the cleared-allowance error when it expires as the clearing confirms", async () => {
      let clock = 1_000;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 3n }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") clock = 3_000;
        return answer;
      };
      const failed = await rent(wallet, () => clock);
      expect(failed).toMatchObject({ name: "AllowanceClearedError", cause: { name: "RentalUnavailableError" } });
      // What the tenant reads is the cleared allowance's own text.
      expect(txOutcome(failed)).toMatchObject({ kind: "failed", text: expect.stringMatching(/^Your earlier MANA authorization was cleared, and the new one didn't go through\./) });
      expect(wallet.sent.map((t) => t.args[1])).toEqual([0n]);
    });

    it("keeps the review's end inside it when the tenant closed the review after the clearing", async () => {
      let open = true;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 3n }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") open = false;
        return answer;
      };
      const failed = await rent(wallet, () => 1_000, { live: () => open, revoke: () => {} });
      expect(failed).toMatchObject({ name: "AllowanceClearedError", cause: { name: "ReviewEndedError" } });
    });

    it("sends nothing at the very millisecond it expires", async () => {
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const failed = await rent(wallet, () => 2_000);
      expect(txOutcome(failed)).toEqual({ kind: "failed", retry: false, text: "This listing expired, so it can't be rented any more. The rental wasn't sent." });
      expect(wallet.sent).toEqual([]);
    });

    it("stays the review's own end when the user's review ended too, not the expiry", async () => {
      let clock = 1_000;
      let open = true;
      const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(rental)], writes: [erc20Abi, rentalsAbi] });
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        if (args.method === "eth_call") {
          clock = 3_000;
          open = false;
        }
        return request(args);
      };
      const failed = await rent(wallet, () => clock, { live: () => open, revoke: () => {} });
      expect(failed).toMatchObject({ name: "ReviewEndedError" });
      expect(wallet.sent).toEqual([]);
    });
  });

  it("refuses a rent above the price the buyer agreed to", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1 });
    await expect(
      acceptRentalListing({ review: reviewAttempt(),
        provider: wallet,
        account: TENANT,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
        rental: listing(),
        periodIndex: 1,
        operator: TENANT,
        agreedWei: 29n * 10n ** 18n,
        client: stubClient({}),
      }),
    ).rejects.toThrow("The rental price changed");
    expect(wallet.sent).toEqual([]);
  });

  it.each([
    ["another token", { tokenId: "43" }],
    ["the Estate with that number", { contractAddress: MAINNET.estate }],
    ["the same LAND on another network", { chainId: 11155111 }],
  ])("asks the wallet for nothing when the listing is for %s", async (_which, over) => {
    const request = vi.fn();
    await expect(
      acceptRentalListing({ review: reviewAttempt(),
        provider: { request } as never,
        account: TENANT,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
        rental: listing(over),
        periodIndex: 0,
        operator: TENANT,
        agreedWei: 14n * 10n ** 18n,
        client: stubClient({}),
      }),
    ).rejects.toThrow("This listing is for another LAND");
    expect(request).not.toHaveBeenCalled();
  });

  it("does not send from another account than the one that started", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(listing())], writes: [rentalsAbi] });
    wallet.emit("accountsChanged", ["0x00000000000000000000000000000000000000bb"]);
    await expect(
      acceptRentalListing({ review: reviewAttempt(),
        provider: wallet,
        account: TENANT,
        asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
        rental: listing(),
        periodIndex: 0,
        operator: TENANT,
        agreedWei: 14n * 10n ** 18n,
        reader: readerOf(wallet),
        client: stubClient({}),
      }),
    ).rejects.toThrow("different account");
  });
});

describe("ensureAllowance with a set but short allowance", () => {
  const ask = (chainId: number, opts: { autoMine?: boolean } = {}) => {
    const wallet = fakeWallet({ account: TENANT, chainId, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 3n }], writes: [erc20Abi], ...opts });
    return { wallet, done: (onStage?: (stage: string) => void) => ensureAllowance(wallet, { chainId, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2), onStage }) };
  };
  const approved = (wallet: ReturnType<typeof fakeWallet>) => wallet.sent.map((t) => t.args[1]);

  it("approves the new amount at once on Polygon, whose MANA takes it", async () => {
    const { wallet, done } = ask(CHAIN.POLYGON);
    await done();
    expect(approved(wallet)).toEqual([14n]);
  });

  it("asks for no second approval while the one it sent may still mine, and for one again once it ended", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [erc20Abi], autoMine: false });
    const again = () => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2) });
    const first = `0x${"1".padStart(64, "0")}`;
    await expect(again()).rejects.toMatchObject({ name: "TxPendingError", txHash: first });
    await expect(again()).rejects.toMatchObject({ name: "TxPendingError", txHash: first });
    expect(wallet.sent).toHaveLength(1);
    wallet.receipts.set(first, 0);
    await expect(again()).rejects.toMatchObject({ name: "TxPendingError", txHash: `0x${"2".padStart(64, "0")}` });
    expect(wallet.sent).toHaveLength(2);
  });

  describe("one the wallet sent again under another hash, so the first never has a receipt", () => {
    /** An allowance the test sets, and a wallet whose transactions never get a receipt. */
    const resent = (start: bigint) => {
      const chain = { allowance: start };
      const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => chain.allowance }], writes: [erc20Abi], autoMine: false });
      const pays = (required: bigint) => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required, review: reviewAttempt(), wait: pollCountedWait(2) });
      return { chain, wallet, pays };
    };
    const FIRST = `0x${"1".padStart(64, "0")}`;

    it("is done once the allowance covers the rent: nothing more is asked", async () => {
      const { chain, wallet, pays } = resent(0n);
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST, clears: false, allows: 14n });
      // A dearer rental is told what that one allows, not what it needs.
      await expect(pays(28n)).rejects.toMatchObject({ txHash: FIRST, allows: 14n });
      chain.allowance = 14n;
      expect(await pays(14n)).toBeNull();
      expect(approved(wallet)).toEqual([14n]);
    });

    it("holds back no later rental: one after the first spent its allowance, nor a dearer one", async () => {
      for (const left of [0n, 14n]) {
        resetUnconfirmedAllowancesForTests();
        const { chain, wallet, pays } = resent(0n);
        await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST });
        chain.allowance = 14n;
        if (left === 0n) expect(await pays(14n)).toBeNull();
        chain.allowance = left;
        await expect(pays(28n)).rejects.toMatchObject({ txHash: `0x${"2".padStart(64, "0")}`, clears: left > 0n });
        expect(approved(wallet)).toEqual([14n, left > 0n ? 0n : 28n]);
      }
    });

    it("is done, when it was a clearing, once nothing is allowed: the new approval is asked for", async () => {
      const { chain, wallet, pays } = resent(3n);
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST, clears: true });
      chain.allowance = 0n;
      await expect(pays(14n)).rejects.toMatchObject({ txHash: `0x${"2".padStart(64, "0")}`, clears: false });
      expect(approved(wallet)).toEqual([0n, 14n]);
    });

    it("holds nothing back after that clearing, also when the wallet declines the approval that follows it", async () => {
      const { chain, wallet, pays } = resent(3n);
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST, clears: true });
      chain.allowance = 0n;
      wallet.reject.add("eth_sendTransaction");
      await expect(pays(14n)).rejects.toMatchObject({ code: 4001 });
      // Allowed from elsewhere since.
      chain.allowance = 14n;
      expect(await pays(14n)).toBeNull();
    });

    it("is asked for again once the wallet cancelled it: its nonce is used and nothing is allowed", async () => {
      resetSentForTests();
      const { wallet, pays } = resent(0n);
      let mined = 7;
      const request = wallet.request.bind(wallet);
      wallet.request = async (args) => {
        if (args.method === "eth_getTransactionByHash") return { hash: (args.params as [string])[0], from: TENANT, nonce: "0x7" };
        if (args.method === "eth_blockNumber") return "0x64";
        if (args.method === "eth_getTransactionCount") return `0x${mined.toString(16)}`;
        return request(args);
      };
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST });
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST });
      mined = 8;
      await expect(pays(14n)).rejects.toMatchObject({ txHash: `0x${"2".padStart(64, "0")}` });
      expect(approved(wallet)).toEqual([14n, 14n]);
    });

    it("still holds a smaller rent back while a clearing may mine: the allowance it would count on is going away", async () => {
      const { wallet, pays } = resent(3n);
      await expect(pays(14n)).rejects.toMatchObject({ txHash: FIRST });
      await expect(pays(2n)).rejects.toMatchObject({ name: "TxPendingError", txHash: FIRST, clears: true });
      expect(approved(wallet)).toEqual([0n]);
    });
  });

  it("sends one approval for two decisions at once: the second waits for the first, then reads its own allowance", async () => {
    let allowed = 0n;
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => allowed }], writes: [erc20Abi] });
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      const answer = await request(args);
      if (args.method === "eth_sendTransaction") allowed = 14n;
      return answer;
    };
    const pays = () => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2) });
    const [first, second] = await Promise.all([pays(), pays()]);
    expect(first).toBe(`0x${"1".padStart(64, "0")}`);
    expect(second).toBeNull();
    expect(wallet.sent).toHaveLength(1);
  });

  it("gives up unsent behind a decision that doesn't end, and sends nothing for it", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [erc20Abi] });
    let answer = (_: unknown) => {};
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => (args.method === "eth_sendTransaction" ? new Promise((resolve) => (answer = resolve)) : request(args));
    const pays = (queueTimeoutMs?: number) => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2), queueTimeoutMs });
    const held = pays();
    await expect(pays(20)).rejects.toMatchObject({ name: "ApprovalBusyError" });
    answer(`0x${"1".padStart(64, "0")}`);
    await held.catch(() => {});
  });

  it.each([
    ["its allowance", "eth_call"],
    ["the account before the wallet is asked", "eth_accounts"],
  ])("ends a decision whose read of %s never answers, unsent, and lets the next one through", async (_read, method) => {
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [erc20Abi] });
    const request = wallet.request.bind(wallet);
    let asked = 0;
    // A wallet that went to sleep: the first such read never answers.
    wallet.request = (args) => (args.method === method && asked++ === 0 ? new Promise(() => {}) : request(args));
    const pays = () => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2), readTimeoutMs: 20, queueTimeoutMs: 2_000 });
    const stalled = pays();
    const next = pays();
    await expect(stalled).rejects.toMatchObject({ name: "ReadTimeoutError" });
    await expect(next).resolves.toBe(`0x${"1".padStart(64, "0")}`);
    expect(wallet.sent).toHaveLength(1);
  });

  it("ends a decision whose check before the prompt never answers, unsent, and lets the next one through", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [erc20Abi] });
    const pays = (beforePrompt?: () => Promise<void>) => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2), beforePrompt, readTimeoutMs: 20, queueTimeoutMs: 2_000 });
    const stalled = pays(() => new Promise(() => {}));
    const next = pays();
    await expect(stalled).rejects.toMatchObject({ name: "ReadTimeoutError" });
    await expect(next).resolves.toBe(`0x${"1".padStart(64, "0")}`);
    expect(wallet.sent).toHaveLength(1);
  });

  it("ends the wait for an approval whose receipt read never answers as still pending, at its deadline", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }], writes: [erc20Abi] });
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => (args.method === "eth_getTransactionReceipt" ? new Promise(() => {}) : request(args));
    const pays = () => ensureAllowance(wallet, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required: 14n, review: reviewAttempt(), wait: pollCountedWait(2), readTimeoutMs: 20 });
    await expect(pays()).rejects.toMatchObject({ name: "TxPendingError", txHash: `0x${"1".padStart(64, "0")}` });
    expect(wallet.sent).toHaveLength(1);
  });

  it("tells a new one still confirming by its own hash, and not as a cleared allowance", async () => {
    const { wallet, done } = ask(CHAIN.ETHEREUM);
    const request = wallet.request.bind(wallet);
    wallet.request = async (args) => {
      const answer = await request(args);
      if (args.method === "eth_sendTransaction" && wallet.sent.length === 2) wallet.receipts.delete(answer as string);
      return answer;
    };
    await expect(done()).rejects.toMatchObject({ name: "TxPendingError", txHash: `0x${"2".padStart(64, "0")}` });
    expect(approved(wallet)).toEqual([0n, 14n]);
  });
});

describe("the next approval decision on a key while an earlier one confirms", () => {
  const FIRST = `0x${"1".padStart(64, "0")}`;
  const SECOND = `0x${"2".padStart(64, "0")}`;
  /** An allowance the test sets, and a wallet whose transactions get a receipt only when the test gives one. */
  const setup = (start: bigint) => {
    const chain = { allowance: start };
    const wallet = fakeWallet({ account: TENANT, chainId: CHAIN.ETHEREUM, reads: [{ abi: erc20Abi, name: "allowance", answer: () => chain.allowance }], writes: [erc20Abi], autoMine: false });
    const pays = (required: bigint, more: Partial<Parameters<typeof ensureAllowance>[1]> = {}, provider: Parameters<typeof ensureAllowance>[0] = wallet) =>
      ensureAllowance(provider, { chainId: CHAIN.ETHEREUM, token: MAINNET.mana, owner: TENANT, spender: MAINNET.rentals, required, review: reviewAttempt(), wait: pollCountedWait(2), ...more });
    return { chain, wallet, pays };
  };
  /** Waits that keep polling until the test gives a receipt. */
  const patient = { pollMs: 5, timeoutMs: 10_000 };

  it("tells it at once by the earlier approval's hash, without waiting for that one's receipt", async () => {
    const { wallet, pays } = setup(0n);
    const first = pays(14n, { wait: patient });
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(1));
    await expect(pays(14n, { queueTimeoutMs: 500 })).rejects.toMatchObject({ name: "TxPendingError", txHash: FIRST, clears: false, allows: 14n });
    wallet.receipts.set(FIRST, 1);
    await expect(first).resolves.toBe(FIRST);
    expect(wallet.sent).toHaveLength(1);
  });

  it("keeps it waiting while a cleared allowance's new approval is still to be signed", async () => {
    const { chain, wallet, pays } = setup(3n);
    const request = wallet.request.bind(wallet);
    let sends = 0;
    let sign = () => {};
    // The second prompt, the approval after the clearing, stays open until the test signs it.
    wallet.request = (args) => (args.method === "eth_sendTransaction" && ++sends === 2 ? new Promise((resolve) => (sign = () => resolve(request(args)))) : request(args));
    const first = pays(14n, { wait: patient });
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(1));
    wallet.receipts.set(FIRST, 1);
    chain.allowance = 0n;
    await vi.waitFor(() => expect(sends).toBe(2));
    await expect(pays(14n, { queueTimeoutMs: 100 })).rejects.toMatchObject({ name: "ApprovalBusyError" });
    expect(wallet.sent).toHaveLength(1);
    sign();
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(2));
    wallet.receipts.set(SECOND, 1);
    await expect(first).resolves.toBe(SECOND);
  });

  it("keeps an approval asked for after an earlier one reverted, also once the earlier decision ends", async () => {
    const { wallet, pays } = setup(0n);
    // The first decision's receipt reads wait for the test, so it ends only after the next decision asked for its own.
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const gated = { ...wallet, request: async (args: { method: string; params?: unknown[] }) => (args.method === "eth_getTransactionReceipt" ? gate.then(() => wallet.request(args)) : wallet.request(args)) };
    const first = pays(14n, { wait: patient }, gated);
    await vi.waitFor(() => expect(wallet.sent).toHaveLength(1));
    wallet.receipts.set(FIRST, 0);
    await expect(pays(14n)).rejects.toMatchObject({ name: "TxPendingError", txHash: SECOND });
    open();
    await expect(first).rejects.toMatchObject({ name: "TxRevertedError" });
    // The one still confirming holds a third back.
    await expect(pays(14n)).rejects.toMatchObject({ name: "TxPendingError", txHash: SECOND });
    expect(wallet.sent).toHaveLength(2);
  });

  it("bounds each receipt read by the decision's read limit when the wait names none", async () => {
    const { wallet, pays } = setup(0n);
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => (args.method === "eth_getTransactionReceipt" ? new Promise(() => {}) : request(args));
    await expect(pays(14n, { readTimeoutMs: 20, wait: { pollMs: 0, timeoutMs: 300, readTimeoutMs: undefined } })).rejects.toMatchObject({ name: "TxPendingError", txHash: FIRST });
  });
});

describe("ACCEPT_RENTAL_LISTING when the wallet stops answering at the rental", () => {
  it("ends the rental unsent once the wallet's account read takes longer than the read limit", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 10n ** 30n }, ...rentableReads(listing())], writes: [rentalsAbi] });
    const request = wallet.request.bind(wallet);
    // A WalletConnect session that went to sleep.
    wallet.request = (args) => (args.method === "eth_accounts" ? new Promise(() => {}) : request(args));
    const rent = acceptRentalListing({
      review: reviewAttempt(),
      provider: wallet,
      account: TENANT,
      asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
      rental: listing(),
      periodIndex: 1,
      operator: TENANT,
      agreedWei: 30n * 10n ** 18n,
      client: stubClient({}),
      reader: { chainId: 1, call: (to: string, data: Hex) => wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<Hex> },
      poll: { retries: 2, delayMs: 0 },
      wait: { pollMs: 0, timeoutMs: 50, readTimeoutMs: 20 },
    });
    await expect(rent).rejects.toMatchObject({ name: "ReadTimeoutError" });
    expect(wallet.sent).toHaveLength(0);
  });

  it("ends the approval in front of the rental unsent once its allowance read takes longer than the rental's read limit", async () => {
    const wallet = fakeWallet({ account: TENANT, chainId: 1, reads: [{ abi: erc20Abi, name: "allowance", answer: () => 0n }, ...rentableReads(listing())], writes: [rentalsAbi, erc20Abi] });
    // The node never answers the allowance (`allowance(address,address)`), and answers everything else.
    const allowance = "0xdd62ed3e";
    const rent = acceptRentalListing({
      review: reviewAttempt(),
      provider: wallet,
      account: TENANT,
      asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" },
      rental: listing(),
      periodIndex: 1,
      operator: TENANT,
      agreedWei: 30n * 10n ** 18n,
      client: stubClient({}),
      reader: {
        chainId: 1,
        call: (to: string, data: Hex) => (data.startsWith(allowance) ? new Promise<Hex>(() => {}) : (wallet.request({ method: "eth_call", params: [{ to, data }] }) as Promise<Hex>)),
      },
      poll: { retries: 2, delayMs: 0 },
      wait: { pollMs: 0, timeoutMs: 50, readTimeoutMs: 20 },
    });
    await expect(rent).rejects.toMatchObject({ name: "ReadTimeoutError" });
    expect(wallet.sent).toHaveLength(0);
  });
});

describe("CLAIM_ASSET and REMOVE_RENTAL", () => {
  const poll = { retries: 2, delayMs: 0 };
  const wait = pollCountedWait(50);

  it("claims the LAND back and waits for the listing to show claimed", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi] });
    const client = stubClient({
      "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "claimed" }) } },
      "GET /shop-api/v1/nfts": { body: { data: [parcelResult({ owner: LESSOR })], total: 1 } },
    });
    const out = await claimAsset({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" }, rental: listing({ status: "executed" }), client, poll, wait });
    expect(out.rental.status).toBe("claimed");
    expect(wallet.sent[0]).toMatchObject({ fn: "claim", args: [[MAINNET.land], [42n]] });
  });

  it.each<[string, string[], string[]]>([
    ["the rental shows claimed first", ["claimed"], [MAINNET.rentals, LESSOR]],
    ["the LAND shows back first", ["executed", "claimed"], [LESSOR]],
  ])("waits for both the rental and the LAND when %s", async (_, statuses, owners) => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi] });
    const client = stubClient({
      "PATCH /shop-api/v1/rentals-listings/rental-1": () => ({ body: { ok: true, data: listing({ status: statuses.shift() as never }) } }),
      "GET /shop-api/v1/nfts": () => ({ body: { data: [parcelResult({ owner: owners.shift()! })], total: 1 } }),
    });
    const out = await claimAsset({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" }, rental: listing({ status: "executed" }), client, poll, wait });
    expect(out.rental.status).toBe("claimed");
    expect([statuses, owners]).toEqual([[], []]);
  });

  it("stops, and says so, when somebody rented the LAND right before its listing was removed", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi] });
    const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "executed" }) } } });
    const error = await removeRental({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" }, client, poll, wait }).catch((e: unknown) => e);
    expect(txOutcome(error)).toEqual({ kind: "indexing", text: "Someone rented this LAND right before its listing was removed. You can claim it back once that rental ends." });
    expect(client.requests).toHaveLength(1);
  });

  it("waits for a LAND listed again before its claim to leave the Rentals contract", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi] });
    const owners = [MAINNET.rentals, LESSOR];
    const nft = (owner: string) => ({ ...parcelResult({ owner }), rental: listing({ status: "open" }) });
    // Its open listing never shows as claimed, so it isn't asked about.
    const client = stubClient({ "GET /shop-api/v1/nfts": () => ({ body: { data: [nft(owners.shift()!)], total: 1 } }) });
    const out = await claimAsset({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" }, rental: listing({ status: "open" }), client, poll, wait });
    expect(out.rental.status).toBe("open");
    expect(client.requests.map((r) => r.method)).toEqual(["GET", "GET"]);
  });

  it("removes a listing by bumping the asset nonce, and says so when the index lags", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi] });
    const client = stubClient({ "PATCH /shop-api/v1/rentals-listings/rental-1": { body: { ok: true, data: listing({ status: "open" }) } } });
    await expect(
      removeRental({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42", openRentalId: "rental-1" }, client, poll, wait }),
    ).rejects.toThrow("did not show as cancelled");
    expect(wallet.sent[0]).toMatchObject({ fn: "bumpAssetIndex", args: [MAINNET.land, 42n] });
  });

  it("reports a still-pending transaction as pending, not failed", async () => {
    const wallet = fakeWallet({ account: LESSOR, chainId: 1, writes: [rentalsAbi], autoMine: false });
    await expect(
      claimAsset({ review: reviewAttempt(), provider: wallet, account: LESSOR, asset: { chainId: 1, contractAddress: MAINNET.land, tokenId: "42" }, rental: listing(), client: stubClient({}), poll, wait }),
    ).rejects.toMatchObject({ name: "TxPendingError" });
  });
});

describe("the rentals API through the one Shop client", () => {
  it("reads listings and the price histogram from the signatures envelopes", async () => {
    const { fetchRentalListings, fetchRentalListingPrices } = await import("@shop/land/rentalListings");
    const client = stubClient({
      "GET /shop-api/v1/rentals-listings": { body: { ok: true, data: { results: [listing()], total: 1, page: 0, pages: 1, limit: 100 } } },
      "GET /shop-api/v1/rental-listings/prices": { body: { ok: true, data: { "1000000000000000000": 3 } } },
    });
    expect(await fetchRentalListings({ nftIds: [`${MAINNET.land}-42`], status: ["open"] }, { client })).toEqual({ results: [listing()], total: 1 });
    const q = new URL(client.requests[0]!.url).searchParams;
    expect([q.getAll("nftIds"), q.getAll("status")]).toEqual([[`${MAINNET.land}-42`], ["open"]]);
    expect(await fetchRentalListingPrices({ category: "parcel", rentalDays: [7] }, { client })).toEqual({ "1000000000000000000": 3 });
    const failing = stubClient({ "GET /shop-api/v1/rentals-listings": { status: 400, body: { ok: false, error: "Invalid status", message: "Invalid status" } } });
    await expect(fetchRentalListings({ status: ["open"] }, { client: failing })).rejects.toThrow("Invalid status");
  });
});

describe("lookAtRental", () => {
  const HASH = `0x${"a".repeat(64)}`;
  const look = async (tenant: string, endsInDays: number, receipt: "none" | "mined" = "none") => {
    const answer = () => [LESSOR, tenant, BigInt(Math.floor((Date.now() + endsInDays * DAY_MS) / 1000))];
    const restore = fakeChain({ contracts: { [MAINNET.rentals]: { abi: rentalsAbi, answer } }, ...(receipt === "none" ? { pending: new Set([HASH]) } : {}) });
    return lookAtRental(listing(), HASH, TENANT, 7).finally(restore);
  };

  it.each([
    ["confirmed when the contract has the tenant there for those days, though that hash never mined", TENANT, 6.9, "confirmed"],
    ["waiting while the contract has somebody else", LESSOR, 6.9, "waiting"],
    ["waiting while what it has is an earlier rental of the tenant's", TENANT, -3, "waiting"],
  ] as const)("is %s", async (_what, tenant, ends, expected) => {
    expect(await look(tenant, ends)).toBe(expected);
  });

  it("is confirmed by its receipt too", async () => {
    expect(await look(LESSOR, -3, "mined")).toBe("confirmed");
  });
});
