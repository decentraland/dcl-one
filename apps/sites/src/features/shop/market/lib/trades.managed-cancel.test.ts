// @vitest-environment jsdom
// An email account's in-app wallet cancelling a trade it signed, through the code a cancellation runs (the confirmed
// intent, guardStep, cancelTrade, the meta-transaction and the relay), with its real signers: the thirdweb session's proxy
// and Magic's client. Only the chain, the relay, the proxy and Magic's frame are stand-ins.

import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { decodeFunctionData, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const magic = vi.hoisted(() => ({ isLoggedIn: vi.fn(), request: vi.fn() }));
vi.mock("magic-sdk", () => ({
  Magic: class {
    user = { isLoggedIn: magic.isLoggedIn };
    rpcProvider = { request: magic.request };
  },
}));
vi.mock("@magic-ext/oauth2", () => ({ OAuthExtension: class {} }));

import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { markMagicSession } from "@/data/lib/auth/magic-session";
import { managedTypedDataCheck } from "@/data/lib/auth/managed-typed-data";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { signedInAs } from "@/data/lib/auth/typed-data";
import { deployedOffChainMarketplaces, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider, IntentRefusedError } from "@shop/market/lib/intentProvider";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import type { TradeCancelIntent } from "@shop/market/lib/signingIntent";
import { CHAIN } from "@shop/model/chain";
import { liveWhile, reviewAttempt, ReviewEndedError } from "@shop/model/review";
import { guardStep } from "../purchase/outcome";
import { fakeChain, noWait, TEST_KEY } from "../testing";
import { cancelTrade, onChainTrade, TRADE_ASSET, type Trade } from "./trades";

const signer = privateKeyToAccount(TEST_KEY);
const ACCOUNT = signer.address.toLowerCase();
const COLLECTION = "0x00000000000000000000000000000000000000c0";
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON);
const OLDER = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address !== MARKET.address)!;

type Typed = { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
const signAs = (typed: Typed) => {
  const { EIP712Domain: _domain, ...types } = typed.types;
  return signer.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message } as never);
};

let restore: (() => void) | null = null;
/** What the relay was handed, and the typed data each signer was asked for. */
let relayed: string[];
let proxied: Typed[];
let magicSigned: Typed[];
/** Runs inside the thirdweb proxy, before it answers (a sign-in that changes meanwhile). */
let duringProxy: () => void;
/** Every method the in-app wallet was asked, by any path: none may be a paid send. */
let methods: string[];

beforeEach(() => {
  resetApprovalQueueForTests();
  localStorage.clear();
  Object.assign(window, { __DCL_PUBLIC__: { magicApiKey: "pk_test" } });
  relayed = [];
  proxied = [];
  magicSigned = [];
  duringProxy = () => {};
  methods = [];
  restore = fakeChain({
    contracts: Object.fromEntries(deployedOffChainMarketplaces(CHAIN.POLYGON).map((m) => [m.address, { abi: MARKETPLACE_ABI, answer: () => 0n }])),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith("/internal/thirdweb-sign")) {
        proxied.push(body.typedData);
        const signature = await signAs(body.typedData);
        duringProxy();
        return new Response(JSON.stringify({ signature }));
      }
      relayed.push(body.transactionData.params[1]);
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"d".repeat(64)}` }));
    }),
  );
  magic.isLoggedIn.mockResolvedValue(true);
  magic.request.mockImplementation(async ({ method, params }: { method: string; params: [string, string] }) => {
    if (method === "eth_accounts") return [ACCOUNT];
    if (method === "eth_signTypedData_v4") {
      const typed = JSON.parse(params[1]) as Typed;
      magicSigned.push(typed);
      return signAs(typed);
    }
    throw new Error(`unexpected ${method}`);
  });
});

afterEach(() => {
  // No cancellation falls back to a transaction the account pays for.
  expect(methods).not.toContain("eth_sendTransaction");
  restore?.();
  restore = null;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  delete (window as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
});

let sessions = 0;
/** A sign-in through thirdweb: each one has a session of its own, the same account's included. */
function signedInWithThirdweb(token = `example-session-${++sessions}`) {
  recordSignIn(ACCOUNT, "managed");
  setThirdwebSession({ token, address: ACCOUNT });
}

function signedInWithMagic() {
  recordSignIn(ACCOUNT, "managed");
  markMagicSession();
}

/** The account's offer of 8 MANA for token 42, signed for `venue`, as the server stores it. */
const offer = (over: Partial<Trade> = {}): Trade => ({
  id: "t-1",
  contract: MARKET.address,
  signer: ACCOUNT,
  signature: `0x${"ab".repeat(65)}`,
  type: "bid",
  network: "MATIC",
  chainId: CHAIN.POLYGON,
  checks: { uses: 1, expiration: Date.UTC(2027, 0, 1), effective: 0, salt: `0x${"5a".repeat(32)}`, contractSignatureIndex: 0, signerSignatureIndex: 0, allowedRoot: "0x", externalChecks: [] },
  sent: [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(CHAIN.POLYGON).address, amount: (8n * 10n ** 18n).toString(), extra: "" }],
  received: [{ assetType: TRADE_ASSET.ERC721, contractAddress: COLLECTION, tokenId: "42", extra: "", beneficiary: ACCOUNT }],
  ...over,
});

const intentFor = (trade: Trade, venue = MARKET.address): TradeCancelIntent => ({
  kind: "tradeCancel",
  account: ACCOUNT,
  chainId: CHAIN.POLYGON,
  venue,
  trade: onChainTrade(trade, ACCOUNT) as unknown as OnChainTrade,
});

/**
 * The offer dialog's cancellation: the confirmation held to the sign-in it was given with, the confirmed intent bound to
 * the original wallet, then guardStep and cancelTrade, through the relay alone.
 */
function cancel(
  trade: Trade,
  opts: { intent?: ReturnType<typeof confirmIntent<TradeCancelIntent>>; review?: ReturnType<typeof reviewAttempt>; signerAlone?: boolean; during?: () => void } = {},
) {
  const provider = askedOf(
    managedShopProvider(ACCOUNT, undefined, async (typed) => {
      opts.during?.();
      await managedTypedDataCheck()(typed);
    }),
  );
  const attempt = opts.review ?? freshReview();
  const review = opts.signerAlone ? attempt : liveWhile(attempt, signedInAs(ACCOUNT));
  const confirmed = opts.intent ?? confirmIntent(intentFor(trade));
  return guardStep(intentProvider(provider, confirmed, () => review.live()), (to) => cancelTrade({ ...to, review, trade, mode: "gasless-only", wait: noWait }));
}

/** `provider`, recording every method it is asked. */
function askedOf(provider: Eip1193Provider): Eip1193Provider {
  const request = provider.request.bind(provider);
  return Object.assign(provider, { request: ((args) => (methods.push(args.method), request(args))) as Eip1193Provider["request"] });
}

/** The trades each relayed cancellation names, by their signatures. */
const relayedTrades = () =>
  relayed.map((data) => {
    const outer = decodeFunctionData({ abi: MARKETPLACE_ABI, data: data as Hex });
    const inner = decodeFunctionData({ abi: MARKETPLACE_ABI, data: (outer.args as readonly unknown[])[1] as Hex });
    return { name: inner.functionName, signatures: ((inner.args as readonly { signature: string }[][])[0] ?? []).map((t) => t.signature) };
  });

describe.each([
  ["a thirdweb session", signedInWithThirdweb, () => proxied],
  ["Magic", signedInWithMagic, () => magicSigned],
] as const)("an email account signed in through %s", (_name, signIn, asked) => {
  it("cancels the trade it confirmed, on the marketplace it was signed for, once", async () => {
    signIn();
    const confirmed = confirmIntent(intentFor(offer()));
    await expect(cancel(offer(), { intent: confirmed })).resolves.toBe(`0x${"d".repeat(64)}`);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]!.domain.verifyingContract).toBe(MARKET.address);
    expect(relayedTrades()).toEqual([{ name: "cancelSignature", signatures: [offer().signature] }]);
    // The same confirmation cancels nothing more.
    await expect(cancel(offer(), { intent: confirmed })).rejects.toBeInstanceOf(IntentRefusedError);
    // An offer signed for an older marketplace is cancelled there.
    const older = offer({ contract: OLDER.address });
    await expect(cancel(older, { intent: confirmIntent(intentFor(older, OLDER.address)) })).resolves.toBe(`0x${"d".repeat(64)}`);
    expect([asked().length, relayed.length]).toEqual([2, 2]);
  });

  it("cancels nothing on a plain request, nor any trade but the confirmed one", async () => {
    signIn();
    const provider = askedOf(managedShopProvider(ACCOUNT, undefined, managedTypedDataCheck()));
    await expect(guardStep(provider, (to) => cancelTrade({ ...to, review: freshReview(), trade: offer(), mode: "gasless-only", wait: noWait }))).rejects.toMatchObject({ code: 4100 });
    // The same terms under another signature or salt are another trade.
    const confirmed = () => confirmIntent(intentFor(offer()));
    await expect(cancel(offer({ signature: `0x${"cd".repeat(65)}` }), { intent: confirmed() })).rejects.toBeInstanceOf(IntentRefusedError);
    await expect(cancel(offer({ checks: { ...offer().checks, salt: `0x${"6b".repeat(32)}` } }), { intent: confirmed() })).rejects.toBeInstanceOf(IntentRefusedError);
    // Confirmed on one marketplace, sent to another.
    await expect(cancel(offer({ contract: OLDER.address }), { intent: confirmed() })).rejects.toBeInstanceOf(IntentRefusedError);
    // An intent nobody confirmed.
    await expect(cancel(offer(), { intent: intentFor(offer()) as never })).rejects.toBeInstanceOf(IntentRefusedError);
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });

  it("signs nothing once the review ended while the cancellation was checked", async () => {
    signIn();
    const review = freshReview();
    await expect(cancel(offer(), { review, during: () => review.revoke() })).rejects.toBeInstanceOf(ReviewEndedError);
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });

  it("signs nothing once the sign-in changed while the cancellation was checked, even to a new one of the same account", async () => {
    const signOut = () => {
      setThirdwebSession(null);
      localStorage.removeItem("dcl:auth:magic-session");
    };
    for (const during of [() => signIn(), signOut]) {
      signIn();
      await expect(cancel(offer(), { during })).rejects.toBeInstanceOf(ReviewEndedError);
      signIn();
      await expect(cancel(offer(), { during, signerAlone: true })).rejects.toMatchObject({ code: 4100 });
    }
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });
});
