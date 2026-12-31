// @vitest-environment jsdom
// An email account's in-app wallet giving the marketplace its permission over a collection, through the code a listing
// runs (the confirmed intent, guardStep, ensureApproval, the meta-transaction and the relay), with its real signers: the
// thirdweb session's proxy and Magic's client. Only the chain, the relay, the proxy and Magic's frame are stand-ins.

import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import type { Hex } from "viem";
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
import { markMagicSession } from "@/data/lib/auth/magic-session";
import { managedTypedDataCheck } from "@/data/lib/auth/managed-typed-data";
import { managedShopProvider, type ResaleAuthority } from "@/data/lib/auth/shop-wallet";
import { recordSignIn } from "@/data/lib/auth/signin-kind";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { signedInAs } from "@/data/lib/auth/typed-data";
import type { RpcCall } from "@/data/lib/creators/chain/collectionFactories";
import { COLLECTION_V2_ABI, deployedOffChainMarketplaces, ERC721_ABI, latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { confirmIntent, intentProvider, IntentRefusedError } from "@shop/market/lib/intentProvider";
import type { OperatorGrantIntent } from "@shop/market/lib/signingIntent";
import { CHAIN } from "@shop/model/chain";
import { liveWhile, reviewAttempt, ReviewEndedError } from "@shop/model/review";
import { guardStep } from "../purchase/outcome";
import { fakeChain, noWait, TEST_KEY } from "../testing";
import { ensureApproval } from "./trades";

const signer = privateKeyToAccount(TEST_KEY);
const ACCOUNT = signer.address.toLowerCase();
const COLLECTION = "0x00000000000000000000000000000000000000c0";
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON);
const TRUE = `0x${"0".repeat(63)}1`;
const GRANT_SELECTOR = "0xa22cb465";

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

beforeEach(() => {
  resetApprovalQueueForTests();
  localStorage.clear();
  Object.assign(window, { __DCL_PUBLIC__: { magicApiKey: "pk_test" } });
  relayed = [];
  proxied = [];
  magicSigned = [];
  duringProxy = () => {};
  restore = fakeChain({ contracts: { [COLLECTION]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "getNonce" ? 0n : false) } } });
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
  restore?.();
  restore = null;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  delete (window as { __DCL_PUBLIC__?: unknown }).__DCL_PUBLIC__;
});

/** Decentraland's factories, answering that they deployed the collection; `during` runs while they are read. */
function factories(during: () => void = () => {}): () => RpcCall {
  return () => async () => {
    during();
    return TRUE;
  };
}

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

const grant = (operator: string = MARKET.address): OperatorGrantIntent => ({ kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN.POLYGON, registry: COLLECTION, operator });

/**
 * The web Shop's word on a resale step, which a permission is (resaleAuthority.ts has its own test): here it agrees to
 * every one, so what decides is the wallet's own checks.
 */
const webShopWord: ResaleAuthority = async () => () => true;

/**
 * TokenSell's permission step: the confirmation held to the sign-in it was given with, the confirmed intent bound to the
 * original wallet, then guardStep and ensureApproval.
 */
function givePermission(
  opts: { during?: () => void; operator?: string; intent?: ReturnType<typeof confirmIntent<OperatorGrantIntent>>; review?: ReturnType<typeof reviewAttempt>; signerAlone?: boolean } = {},
) {
  const provider = managedShopProvider(ACCOUNT, undefined, managedTypedDataCheck(factories(opts.during)), undefined, undefined, webShopWord);
  // `signerAlone`: a confirmation not held to the sign-in, so the wallet's own hold is what stops it.
  const attempt = opts.review ?? freshReview();
  const review = opts.signerAlone ? attempt : liveWhile(attempt, signedInAs(ACCOUNT));
  const confirmed = opts.intent ?? confirmIntent(grant(opts.operator));
  const operator = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address === (opts.operator ?? MARKET.address));
  return guardStep(intentProvider(provider, confirmed, () => review.live()), (to) =>
    ensureApproval({ ...to, review, contractAddress: COLLECTION, chainId: CHAIN.POLYGON, operator, wait: noWait, account: ACCOUNT }),
  );
}

describe.each([
  ["a thirdweb session", signedInWithThirdweb, () => proxied],
  ["Magic", signedInWithMagic, () => magicSigned],
] as const)("an email account signed in through %s", (_name, signIn, asked) => {
  it("gives the marketplace its permission over the collection as the seller confirmed it, once", async () => {
    signIn();
    const confirmed = confirmIntent(grant());
    await expect(givePermission({ intent: confirmed })).resolves.toBe(`0x${"d".repeat(64)}`);
    expect(asked()).toHaveLength(1);
    expect(asked()[0]!.domain.verifyingContract).toBe(COLLECTION);
    expect(relayed).toHaveLength(1);
    // The same confirmation asks for nothing more.
    await expect(givePermission({ intent: confirmed })).rejects.toBeInstanceOf(IntentRefusedError);
    expect([asked().length, relayed.length]).toEqual([1, 1]);
  });

  it("gives it on no plain request, to no older marketplace, and for no confirmation of other terms", async () => {
    signIn();
    const provider = managedShopProvider(ACCOUNT, undefined, managedTypedDataCheck(factories()), undefined, undefined, webShopWord);
    await expect(
      guardStep(provider, (to) => ensureApproval({ ...to, review: freshReview(), contractAddress: COLLECTION, chainId: CHAIN.POLYGON, wait: noWait, account: ACCOUNT })),
    ).rejects.toMatchObject({ code: 4100 });
    const older = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address !== MARKET.address)!;
    await expect(givePermission({ operator: older.address })).rejects.toMatchObject({ code: 4100 });
    await expect(givePermission({ intent: confirmIntent({ ...grant(), registry: "0x00000000000000000000000000000000000000c1" }) })).rejects.toBeInstanceOf(IntentRefusedError);
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });

  it("signs nothing once the review ended while the collection was looked up", async () => {
    signIn();
    const review = freshReview();
    await expect(givePermission({ review, during: () => review.revoke() })).rejects.toBeInstanceOf(ReviewEndedError);
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });

  it("signs nothing once the sign-in changed while the collection was looked up, even to a new one of the same account", async () => {
    const signOut = () => {
      setThirdwebSession(null);
      localStorage.removeItem("dcl:auth:magic-session");
    };
    for (const during of [() => signIn(), signOut]) {
      signIn();
      // The screen's confirmation ends with its sign-in; and the wallet, asked under a confirmation that doesn't, refuses.
      await expect(givePermission({ during })).rejects.toBeInstanceOf(ReviewEndedError);
      signIn();
      await expect(givePermission({ during, signerAlone: true })).rejects.toMatchObject({ code: 4100 });
    }
    expect([asked().length, relayed.length]).toEqual([0, 0]);
  });
});

describe("the in-app wallet's signer", () => {
  it("stays the one the signature began with: a thirdweb session that appears during Magic's proof refuses it", async () => {
    signedInWithMagic();
    magic.request.mockImplementationOnce(async () => {
      setThirdwebSession({ token: "example-session", address: ACCOUNT });
      return [ACCOUNT];
    });
    await expect(givePermission({ signerAlone: true })).rejects.toMatchObject({ code: 4100 });
    expect([proxied.length, magicSigned.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it("asks Magic nothing once the review ended during its proof", async () => {
    signedInWithMagic();
    const review = freshReview();
    magic.request.mockImplementationOnce(async () => {
      review.revoke();
      return [ACCOUNT];
    });
    await expect(givePermission({ review })).rejects.toBeInstanceOf(ReviewEndedError);
    expect([magicSigned.length, relayed.length]).toEqual([0, 0]);
  });

  it("hands back no signature made while the sign-in changed, and nothing reaches the relay", async () => {
    signedInWithThirdweb();
    duringProxy = () => signedInWithThirdweb();
    await expect(givePermission({ signerAlone: true })).rejects.toMatchObject({ code: 4100 });
    signedInWithThirdweb();
    await expect(givePermission()).rejects.toBeInstanceOf(ReviewEndedError);
    expect(proxied).toHaveLength(2);
    expect(relayed).toHaveLength(0);
  });

  it("signs an exact revocation on a plain request, as before", async () => {
    signedInWithThirdweb();
    const provider = managedShopProvider(ACCOUNT, undefined, managedTypedDataCheck(factories()), undefined, undefined, webShopWord);
    const revoke = `${GRANT_SELECTOR}${MARKET.address.slice(2).padStart(64, "0")}${"0".repeat(64)}` as Hex;
    const typed = {
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
        MetaTransaction: [
          { name: "nonce", type: "uint256" },
          { name: "from", type: "address" },
          { name: "functionSignature", type: "bytes" },
        ],
      },
      domain: { name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: `0x${CHAIN.POLYGON.toString(16).padStart(64, "0")}` },
      primaryType: "MetaTransaction",
      message: { nonce: "0", from: ACCOUNT, functionSignature: revoke },
    };
    await expect(provider.request({ method: "eth_signTypedData_v4", params: [ACCOUNT, JSON.stringify(typed)] })).resolves.toMatch(/^0x/);
    expect(proxied).toHaveLength(1);
  });
});
