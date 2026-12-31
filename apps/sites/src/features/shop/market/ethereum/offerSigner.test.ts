// The whole way of an offer's signature: the offer's own builder, the confirmed intent's wrapper, the in-app wallet and
// this signer, with a key made per test run.
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landNetwork } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { ReviewEndedError } from "@shop/model/review";
import { confirmIntent, intentProvider } from "@shop/market/lib/intentProvider";
import type { BidIntent, ListingIntent, RentalIntent } from "@shop/market/lib/signingIntent";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { PeriodOption } from "@shop/land/rentalTerms";
import { listingPeriods, signRental } from "../../land/rentals";
import { createBidTrade, createManaListing } from "../lib/trades";
import { sameEthereumWallet, type EthereumWallet } from "./capability";
import { magicSignTypedData, resetMagicForTests, setMagicConnectForTests } from "./magic";
import { createOfferSigner } from "./offerSigner";
import { SIGNER_DEADLINE_MS } from "./sender";
import { fakeMagic } from "./testing";
import { InAppSignerUnavailableError, SignInEndedError } from "./thirdweb";
import { createOfferSign } from "./wallets";

const { land, estate } = landNetwork(CHAIN.ETHEREUM);
const FINGERPRINT = `0x${"f0".repeat(32)}` as const;
const PRICE = 5n * 10n ** 18n;
/** A confirmation that stays live. */
const REVIEW = { live: () => true, seen: undefined };
const WEEK = 7 * 86_400_000;

describe("an email account's offer on Ethereum", () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const account = key.address.toLowerCase();
  let expiresAtMs: number;
  let holds: boolean;
  let live: boolean;
  const asked = vi.fn();
  const sign = vi.fn(async (typed: unknown): Promise<string | null> => key.signTypedData(typed as never));
  const everyday = vi.fn(async () => {
    throw new Error("Polygon only");
  });

  beforeEach(() => {
    expiresAtMs = Math.floor(Date.now() / 1000) * 1000 + WEEK;
    holds = true;
    live = true;
    vi.clearAllMocks();
    sign.mockImplementation(async (typed) => key.signTypedData(typed as never));
  });

  const bid = (over: Partial<BidIntent> = {}): BidIntent => ({ kind: "bid", account, chainId: CHAIN.ETHEREUM, asset: { kind: "token", contract: land, tokenId: 7n }, priceWei: PRICE, expiresAtMs, ...over });
  const wallet = (signOffer = createOfferSigner({ buildChainId: () => CHAIN.ETHEREUM, held: () => holds, sign })) => managedShopProvider(account, asked, everyday, undefined, signOffer);
  /** Signs the trade the offer dialog builds, through the wallet bound to `intent`. */
  const make = (intent: BidIntent, over: { priceWei?: bigint; fingerprint?: string; contractAddress?: string; tokenId?: string } = {}, from = wallet()) =>
    createBidTrade(
      {
        provider: intentProvider(from, confirmIntent(intent), () => live),
        review: REVIEW,
        asset: { contractAddress: over.contractAddress ?? land, chainId: CHAIN.ETHEREUM, tokenId: over.tokenId ?? "7" },
        priceWei: over.priceWei ?? PRICE,
        expiresAtMs,
        fingerprint: over.fingerprint,
      },
      { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
    );

  it("should be signed as the offer's builder makes it, by the account", async () => {
    const trade = await make(bid());
    expect(trade).toMatchObject({ signer: account, type: "bid", chainId: CHAIN.ETHEREUM, network: "ETHEREUM", signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) });
    expect(sign).toHaveBeenCalledOnce();
    // Nothing of it goes through the everyday check or signer, which take Polygon alone.
    expect(everyday).not.toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
  });

  it("should be signed for an Estate with its fingerprint", async () => {
    const asset = { kind: "token" as const, contract: estate, tokenId: 3n, extra: FINGERPRINT };
    await expect(make(bid({ asset }), { contractAddress: estate, tokenId: "3", fingerprint: FINGERPRINT })).resolves.toMatchObject({ type: "bid" });
  });

  it("should not be signed when it isn't what was confirmed", async () => {
    await expect(make(bid(), { priceWei: PRICE + 1n })).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  it("should not be signed for a token that can't be offered for", async () => {
    const asset = { kind: "token" as const, contract: estate, tokenId: 3n };
    await expect(make(bid({ asset }), { contractAddress: estate, tokenId: "3" })).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
  });

  it("should not be signed with the switch off or the session gone", async () => {
    holds = false;
    await expect(make(bid())).rejects.toMatchObject({ reason: "capability" });
    expect(sign).not.toHaveBeenCalled();
  });

  it("should not be handed back when that changed while it was signed", async () => {
    sign.mockImplementation(async (typed) => {
      holds = false;
      return key.signTypedData(typed as never);
    });
    await expect(make(bid())).rejects.toMatchObject({ reason: "capability" });
  });

  it.each<[string, () => Promise<string | null>]>([
    ["another key signed it", async () => privateKeyToAccount(generatePrivateKey()).signTypedData({ domain: {}, types: { A: [{ name: "a", type: "uint256" }] }, primaryType: "A", message: { a: 1n } })],
    ["there is no session to sign with", async () => null],
    ["the wallet fails", async () => Promise.reject(new Error("down"))],
    ["the wallet can't sign here", async () => Promise.reject(new InAppSignerUnavailableError("down"))],
    ["what it answers is no signature", async () => "0x1234"],
  ])("should not be handed back when %s", async (_, answer) => {
    sign.mockImplementation(answer);
    await expect(make(bid())).rejects.toMatchObject({ reason: "signer" });
  });

  it("should say the sign-in ended, not that the wallet failed, when it ended while the wallet signed", async () => {
    sign.mockImplementation(async () => Promise.reject(new SignInEndedError("The account's sign-in changed.")));
    await expect(make(bid())).rejects.toMatchObject({ reason: "capability" });
  });

  it("should say the sign-in ended, not that the wallet failed, when it ended while another key's signature came back", async () => {
    sign.mockImplementation(async () => {
      holds = false;
      return privateKeyToAccount(generatePrivateKey()).signTypedData({ domain: {}, types: { A: [{ name: "a", type: "uint256" }] }, primaryType: "A", message: { a: 1n } });
    });
    await expect(make(bid())).rejects.toMatchObject({ reason: "capability" });
  });

  it.each([
    ["the sign-in ended when thirdweb fails after the account's wallet changed", true, "capability"],
    ["the wallet failed when thirdweb fails on the same sign-in", false, "signer"],
  ] as const)("should say %s", async (_, changes, reason) => {
    let current: { kind: "thirdweb"; session: string } = { kind: "thirdweb", session: "one sign-in" };
    const magic = vi.fn();
    const thirdweb = vi.fn(async () => {
      if (changes) current = { kind: "thirdweb", session: "another sign-in" };
      throw new Error("thirdweb is down");
    });
    const picked = createOfferSign({ wallet: () => current, buildChainId: () => CHAIN.ETHEREUM, thirdweb, magic });
    await expect(make(bid(), {}, wallet(createOfferSigner({ buildChainId: () => CHAIN.ETHEREUM, held: () => holds, sign: picked })))).rejects.toMatchObject({ reason });
    expect(thirdweb).toHaveBeenCalledOnce();
    // Nothing falls back to Magic or to the everyday signer.
    expect(magic).not.toHaveBeenCalled();
    expect(everyday).not.toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
  });

  it("should be refused where no host handed the wallet a signer of offers", async () => {
    await expect(make(bid(), {}, managedShopProvider(account, asked, everyday))).rejects.toMatchObject({ code: 4200 });
    expect(asked).not.toHaveBeenCalled();
  });

  it("should be refused on a plain request", async () => {
    let typed: unknown;
    await make(bid(), {}, managedShopProvider(account, asked, everyday, undefined, async (_account, data) => ((typed = data), "0x"))).catch(() => {});
    await expect(wallet().request({ method: "eth_signTypedData_v4", params: [account, JSON.stringify(typed)] })).rejects.toMatchObject({ code: 4100 });
    expect(sign).not.toHaveBeenCalled();
  });

  describe("when it is a listing", () => {
    const listing = (over: Partial<ListingIntent> = {}): ListingIntent => ({ kind: "listing", account, chainId: CHAIN.ETHEREUM, asset: { kind: "token", contract: land, tokenId: 7n }, price: { kind: "mana", wei: PRICE }, beneficiary: account, uses: 1, expiresAtMs, ...over });
    const list = (intent: ListingIntent, priceWei = PRICE, from = wallet()) =>
      createManaListing(
        { provider: intentProvider(from, confirmIntent(intent), () => live), review: REVIEW, nft: { contractAddress: (intent.asset as { contract: string }).contract, chainId: intent.chainId, tokenId: "7" }, priceWei, expiresAtMs },
        { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
      );

    it("should be signed as its builder makes it, by the account, and by nothing else of the wallet", async () => {
      await expect(list(listing())).resolves.toMatchObject({ signer: account, type: "public_nft_order", chainId: CHAIN.ETHEREUM, received: [{ amount: PRICE.toString(), beneficiary: account }] });
      expect(sign).toHaveBeenCalledOnce();
      expect([asked.mock.calls.length, everyday.mock.calls.length]).toEqual([0, 0]);
    });

    it("should not be signed at another price, for a NAME, or once the wallet isn't the one it was confirmed with", async () => {
      await expect(list(listing(), PRICE - 1n)).rejects.toMatchObject({ code: 4100 });
      await expect(list(listing({ asset: { kind: "token", contract: landNetwork(CHAIN.ETHEREUM).nameRegistrar, tokenId: 7n } }))).rejects.toThrow();
      holds = false;
      await expect(list(listing())).rejects.toMatchObject({ reason: "capability" });
      expect(sign).not.toHaveBeenCalled();
    });

    it("should not be signed where no host hands the wallet a signer for it, whatever a resale's word is", async () => {
      await expect(list(listing(), PRICE, managedShopProvider(account, asked, everyday, undefined, undefined, async () => () => true))).rejects.toMatchObject({ code: 4200 });
      expect([asked.mock.calls.length, everyday.mock.calls.length]).toEqual([0, 0]);
    });

    describe("and it is a rental's", () => {
      const rental = (over: Partial<RentalIntent> = {}): RentalIntent => ({ kind: "rentalListing", account, chainId: CHAIN.ETHEREUM, contract: land, tokenId: 7n, pricePerDay: PRICE, days: [7, 30], expiresAtMs, indexes: [0n, 1n, 4n], ...over });
      const rent = (intent: RentalIntent, nonces = ["0", "1", "4"], from = wallet()) =>
        signRental({ provider: intentProvider(from, confirmIntent(intent), () => live), review: REVIEW, account, asset: { chainId: CHAIN.ETHEREUM, contractAddress: land, tokenId: "7" }, periods: listingPeriods("5", [PeriodOption.ONE_WEEK, PeriodOption.ONE_MONTH]), expiresAt: expiresAtMs, nonces });

      it("should be signed as its builder makes it, by the account alone", async () => {
        await expect(rent(rental())).resolves.toMatchObject({ contractAddress: land, tokenId: "7", nonces: ["0", "1", "4"], signature: expect.stringMatching(/^0x[0-9a-f]{128}(1b|1c)$/) });
        expect([sign.mock.calls.length, asked.mock.calls.length, everyday.mock.calls.length]).toEqual([1, 0, 0]);
      });

      it("should not be signed at another index, on another chain's LAND, unconfirmed, or once its wallet doesn't hold", async () => {
        await expect(rent(rental(), ["0", "1", "5"])).rejects.toMatchObject({ code: 4100 });
        await expect(rent(rental({ chainId: CHAIN.SEPOLIA }))).rejects.toMatchObject({ code: 4100 });
        await expect(wallet().request({ method: "eth_signTypedData_v4", params: [account, { primaryType: "Listing", domain: {}, types: {}, message: {} }] })).rejects.toMatchObject({ code: 4100 });
        holds = false;
        await expect(rent(rental())).rejects.toMatchObject({ reason: "capability" });
        expect(sign).not.toHaveBeenCalled();
      });
    });

    it("should leave one on Polygon to the resale's own rule", async () => {
      await expect(list(listing({ chainId: CHAIN.POLYGON }))).rejects.toMatchObject({ code: 4100 });
      expect(sign).not.toHaveBeenCalled();
    });
  });
});

describe("an offer on Ethereum signed through Magic", () => {
  let magic: ReturnType<typeof fakeMagic>;
  const asked = vi.fn();
  const everyday = vi.fn(async () => {
    throw new Error("Polygon only");
  });

  beforeEach(() => {
    magic = fakeMagic(CHAIN.ETHEREUM);
    setMagicConnectForTests(async () => magic.client);
    vi.clearAllMocks();
  });
  afterEach(() => {
    resetMagicForTests();
    setMagicConnectForTests(null);
  });

  /** Signs the trade the offer dialog builds for `account`, with its Magic sign-in picked as the site picks it. */
  const make = (account: string, live: () => boolean = () => true) => {
    const expiresAtMs = Math.floor(Date.now() / 1000) * 1000 + WEEK;
    const intent: BidIntent = { kind: "bid", account, chainId: CHAIN.ETHEREUM, asset: { kind: "token", contract: land, tokenId: 7n }, priceWei: PRICE, expiresAtMs };
    const signOffer = createOfferSigner({
      buildChainId: () => CHAIN.ETHEREUM,
      held: () => true,
      sign: createOfferSign({ wallet: () => ({ kind: "magic", key: "pk_example_magic", mark: "example-mark-1" }), buildChainId: () => CHAIN.ETHEREUM, thirdweb: () => null, magic: magicSignTypedData }),
    });
    return createBidTrade(
      {
        provider: intentProvider(managedShopProvider(account, asked, everyday, undefined, signOffer), confirmIntent(intent), live),
        review: { live, seen: undefined },
        asset: { contractAddress: land, chainId: CHAIN.ETHEREUM, tokenId: "7" },
        priceWei: PRICE,
        expiresAtMs,
      },
      { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
    );
  };

  describe("held to the Magic sign-in it was confirmed with", () => {
    let mark: string;
    beforeEach(() => void (mark = "example-mark-1"));
    /** The account's wallet now: its Magic sign-in, whose mark changes when the account signs in through Magic again. */
    const now = (): EthereumWallet => ({ kind: "magic", key: "pk_example_magic", mark });
    /**
     * The offer as the dialog makes it, held to the wallet the account had when it confirmed (`walletHeld`). `setup` runs
     * once it was confirmed and before it is signed, as the offer reads the chain.
     */
    const heldOffer = (live: () => boolean = () => true, setup: () => void = () => {}) => {
      const account = magic.state.address;
      const expiresAtMs = Math.floor(Date.now() / 1000) * 1000 + WEEK;
      const intent: BidIntent = { kind: "bid", account, chainId: CHAIN.ETHEREUM, asset: { kind: "token", contract: land, tokenId: 7n }, priceWei: PRICE, expiresAtMs };
      const confirmedWith = now();
      const signOffer = createOfferSigner({
        buildChainId: () => CHAIN.ETHEREUM,
        held: () => sameEthereumWallet(now(), confirmedWith),
        sign: createOfferSign({ wallet: now, buildChainId: () => CHAIN.ETHEREUM, thirdweb: () => null, magic: magicSignTypedData }),
      });
      return createBidTrade(
        {
          provider: intentProvider(managedShopProvider(account, asked, everyday, undefined, signOffer), confirmIntent(intent), live),
          review: { live, seen: undefined },
          asset: { contractAddress: land, chainId: CHAIN.ETHEREUM, tokenId: "7" },
          priceWei: PRICE,
          expiresAtMs,
        },
        { readIndexes: async () => (setup(), { contractSignatureIndex: 0, signerSignatureIndex: 0 }) },
      );
    };
    /** Signatures Magic was asked for. */
    const signatures = () => magic.state.asked.filter((method) => method === "eth_signTypedData_v4").length;

    it("should be signed while the sign-in stays the one it was confirmed with", async () => {
      await expect(heldOffer()).resolves.toMatchObject({ signer: magic.state.address });
      expect(signatures()).toBe(1);
    });

    it("should ask Magic for no signature once the account signed in through Magic again before the offer was signed", async () => {
      await expect(heldOffer(undefined, () => void (mark = "example-mark-2"))).rejects.toMatchObject({ reason: "capability" });
      expect(signatures()).toBe(0);
    });

    it("should hand back no signature once the account signed in through Magic again while Magic signed", async () => {
      let release!: () => void;
      magic.state.gate = new Promise<void>((resolve) => (release = resolve));
      const attempt = heldOffer().catch((e: unknown) => e);
      await vi.waitFor(() => expect(signatures()).toBe(1));
      mark = "example-mark-2";
      release();
      expect(await attempt).toMatchObject({ reason: "capability" });
    });

    it.each([
      ["say the review ended when it ended while Magic's client was made, and the client then failed", true],
      ["keep it the wallet's failure when Magic's client fails with nothing else changed", false],
    ] as const)("should %s", async (_, ends) => {
      let live = true;
      setMagicConnectForTests(async () => {
        if (ends) live = false;
        throw new Error("connect failed");
      });
      const answer = await heldOffer(() => live).catch((e: unknown) => e);
      if (ends) expect(answer).toBeInstanceOf(ReviewEndedError);
      else expect(answer).toMatchObject({ reason: "signer" });
      expect(signatures()).toBe(0);
    });
  });

  it("should be signed by the account's Magic client on Ethereum", async () => {
    await expect(make(magic.state.address)).resolves.toMatchObject({ signer: magic.state.address, type: "bid", chainId: CHAIN.ETHEREUM });
    expect(magic.state.asked).toContain("eth_signTypedData_v4");
    expect(everyday).not.toHaveBeenCalled();
  });

  it.each(["its time ran out", "its review ended"])(
    "should ask Magic for no signature when %s while Magic's login was proven again, and a fresh offer is still signed",
    async (why) => {
      vi.useFakeTimers();
      try {
        let release!: () => void;
        // The first chain-id read proves the new client; the second, the signature's proof.
        magic.state.holdChainId = { at: 2, until: new Promise<void>((resolve) => (release = resolve)) };
        let live = true;
        const attempt = make(magic.state.address, () => live).catch((e: unknown) => e);
        if (why === "its time ran out") {
          await vi.advanceTimersByTimeAsync(SIGNER_DEADLINE_MS + 1);
        } else {
          await vi.advanceTimersByTimeAsync(100);
          live = false;
        }
        expect(magic.state.chainIdReads).toBe(2);
        release();
        await vi.advanceTimersByTimeAsync(1);
        const error = await attempt;
        if (why === "its time ran out") expect(error).toMatchObject({ reason: "signer" });
        else expect(error).toBeInstanceOf(ReviewEndedError);
        await vi.advanceTimersByTimeAsync(1);
        expect(magic.state.asked).not.toContain("eth_signTypedData_v4");
      } finally {
        vi.useRealTimers();
      }
      await expect(make(magic.state.address)).resolves.toMatchObject({ signer: magic.state.address, type: "bid" });
      expect(magic.state.asked.filter((method) => method === "eth_signTypedData_v4")).toHaveLength(1);
    },
  );

  it("should not be handed back, and keep it the wallet's failure, when Magic's account is no address", async () => {
    magic.state.accounts = ["not-an-address"];
    await expect(make(magic.state.address)).rejects.toMatchObject({ reason: "signer" });
    expect(magic.state.asked).not.toContain("eth_signTypedData_v4");
  });

  it("should not be handed back, and say the sign-in ended, when Magic is logged in as another account", async () => {
    const other = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    await expect(make(other)).rejects.toMatchObject({ reason: "capability" });
    expect(magic.state.asked).not.toContain("eth_signTypedData_v4");
  });
});
