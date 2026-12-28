import { encodeFunctionData, parseAbi } from "viem";
import { describe, expect, it } from "vitest";

import { CHAIN } from "../../model/chain";
import { MARKETPLACE_ABI as COUPON_MARKETPLACE_ABI } from "../../checkout/chain/abi";
import { COUPON_MANAGER_ABI, deployedOffChainMarketplaces, latestOffChainMarketplace, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI } from "./contracts";
import type { OnChainTrade } from "./sendIntent";
import { boundKind, checkSigningIntent, IntentMismatchError, type BidIntent, type ListingIntent, type OfferAcceptIntent, type OperatorGrantIntent, type OrderCancelIntent, type TradeCancelIntent, type TransferIntent } from "./signingIntent";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const ATTACKER = "0x00000000000000000000000000000000000000ee";
const FRIEND = "0x00000000000000000000000000000000000000f1";
const COLLECTION = "0x00000000000000000000000000000000000000c0";
const CHAIN_ID = CHAIN.POLYGON;
const MARKET = latestOffChainMarketplace(CHAIN_ID);
const MANA = manaToken(CHAIN_ID).address;
const SALT = `0x${CHAIN_ID.toString(16).padStart(64, "0")}`;
const EXPIRES_MS = Date.UTC(2027, 0, 1);
const EXPIRES_S = String(EXPIRES_MS / 1000);
const PRICE = 100n * 10n ** 18n;

// The Trade typed data as the Shop's `tradeTypedData` and the creators' `tradeSigner` hand it to the wallet: through
// JSON, so every uint256 is a decimal string.
const TYPES = {
  EIP712Domain: [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "verifyingContract", type: "address" },
    { name: "salt", type: "bytes32" },
  ],
  Trade: [
    { name: "checks", type: "Checks" },
    { name: "sent", type: "AssetWithoutBeneficiary[]" },
    { name: "received", type: "Asset[]" },
  ],
  Asset: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
    { name: "beneficiary", type: "address" },
  ],
  AssetWithoutBeneficiary: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
  ],
  Checks: [
    { name: "uses", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "effective", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "contractSignatureIndex", type: "uint256" },
    { name: "signerSignatureIndex", type: "uint256" },
    { name: "allowedRoot", type: "bytes32" },
    { name: "externalChecks", type: "ExternalCheck[]" },
  ],
  ExternalCheck: [
    { name: "contractAddress", type: "address" },
    { name: "selector", type: "bytes4" },
    { name: "value", type: "bytes" },
    { name: "required", type: "bool" },
  ],
};

type Json = Record<string, any>;

function trade(sent: Json[], received: Json[], checks: Partial<Json> = {}): Json {
  return JSON.parse(
    JSON.stringify({
      types: TYPES,
      domain: { name: MARKET.name, version: MARKET.version, verifyingContract: MARKET.address, salt: SALT },
      primaryType: "Trade",
      message: {
        checks: {
          uses: "1",
          expiration: EXPIRES_S,
          effective: "1765000000",
          salt: `0x${"ab".repeat(32)}`,
          contractSignatureIndex: "0",
          signerSignatureIndex: "0",
          allowedRoot: `0x${"0".repeat(64)}`,
          externalChecks: [],
          ...checks,
        },
        sent,
        received,
      },
    }),
  );
}

const token = (tokenId = "42", extra = "0x") => ({ assetType: "3", contractAddress: COLLECTION, value: tokenId, extra });
const item = (itemId = "7") => ({ assetType: "4", contractAddress: COLLECTION, value: itemId, extra: "0x" });
const mana = (wei: bigint, assetType = "1") => ({ assetType, contractAddress: MANA, value: wei.toString(), extra: "0x" });
const to = (asset: Json, beneficiary: string) => ({ ...asset, beneficiary });

const listing: ListingIntent = {
  kind: "listing",
  account: ACCOUNT,
  chainId: CHAIN_ID,
  asset: { kind: "token", contract: COLLECTION, tokenId: 42n },
  price: { kind: "mana", wei: PRICE },
  beneficiary: ACCOUNT,
  uses: 1,
  expiresAtMs: EXPIRES_MS,
};
const listed = () => trade([token()], [to(mana(PRICE), ACCOUNT)]);

const bid: BidIntent = {
  kind: "bid",
  account: ACCOUNT,
  chainId: CHAIN_ID,
  asset: { kind: "token", contract: COLLECTION, tokenId: 42n },
  priceWei: PRICE,
  expiresAtMs: EXPIRES_MS,
};
const bidded = () => trade([mana(PRICE)], [to(token(), ACCOUNT)]);

const ok = (intent: Parameters<typeof checkSigningIntent>[0], typed: unknown) => expect(() => checkSigningIntent(intent, typed)).not.toThrow();
const refused = (intent: Parameters<typeof checkSigningIntent>[0], typed: unknown) => expect(() => checkSigningIntent(intent, typed)).toThrow(IntentMismatchError);
const reason = (intent: Parameters<typeof checkSigningIntent>[0], typed: unknown) => {
  try {
    checkSigningIntent(intent, typed);
  } catch (e) {
    return (e as IntentMismatchError).reason;
  }
  return null;
};

describe("a listing", () => {
  it("signs exactly the confirmed token, price, payee, uses and expiry", () => {
    ok(listing, listed());
  });

  it("refuses another price, payee, token, collection or price kind", () => {
    refused(listing, trade([token()], [to(mana(1n), ACCOUNT)]));
    refused(listing, trade([token()], [to(mana(PRICE + 1n), ACCOUNT)]));
    refused(listing, trade([token()], [to(mana(PRICE), ATTACKER)]));
    refused(listing, trade([token("43")], [to(mana(PRICE), ACCOUNT)]));
    refused(listing, trade([{ ...token(), contractAddress: ATTACKER }], [to(mana(PRICE), ACCOUNT)]));
    refused(listing, trade([token()], [to(mana(PRICE, "2"), ACCOUNT)]));
    refused(listing, trade([token()], [to({ ...mana(PRICE), contractAddress: ATTACKER }, ACCOUNT)]));
  });

  it("refuses a later expiry, other uses, an allow-list root or an external check, and accepts an earlier expiry", () => {
    ok(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { expiration: String(EXPIRES_MS / 1000 - 1) }));
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { expiration: String(EXPIRES_MS / 1000 + 1) }));
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { uses: "2" }));
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { allowedRoot: `0x${"1".padStart(64, "0")}` }));
    refused(
      listing,
      trade([token()], [to(mana(PRICE), ACCOUNT)], { externalChecks: [{ contractAddress: ATTACKER, selector: "0x12345678", value: "0x", required: true }] }),
    );
  });

  it("names what differs, for the report", () => {
    expect(reason(listing, trade([token()], [to(mana(1n), ACCOUNT)]))).toBe("received");
    expect(reason(listing, trade([token("43")], [to(mana(PRICE), ACCOUNT)]))).toBe("sent");
    expect(reason(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { uses: "2" }))).toBe("uses");
    expect(reason(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { expiration: String(EXPIRES_MS / 1000 + 1) }))).toBe("expiration");
    expect(reason(listing, { ...listed(), primaryType: "Other" })).toBe("kind");
  });

  it("takes the trade's salt only as one word", () => {
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { salt: "0xab" }));
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT)], { salt: `0x${"ab".repeat(33)}` }));
  });

  it("refuses a second asset sent or received, and extra fields", () => {
    refused(listing, trade([token(), token("43")], [to(mana(PRICE), ACCOUNT)]));
    refused(listing, trade([token()], [to(mana(PRICE), ACCOUNT), to(mana(1n), ATTACKER)]));
    refused(listing, trade([token()], []));
    refused(listing, trade([{ ...token(), beneficiary: ACCOUNT }], [to(mana(PRICE), ACCOUNT)]));
    const extraKey = listed();
    extraKey.message.note = "x";
    refused(listing, extraKey);
  });

  it("binds the estate fingerprint the screen confirmed", () => {
    const fingerprint = `0x${"cd".repeat(32)}` as const;
    const estate: ListingIntent = { ...listing, asset: { kind: "token", contract: COLLECTION, tokenId: 42n, extra: fingerprint } };
    ok(estate, trade([token("42", fingerprint)], [to(mana(PRICE), ACCOUNT)]));
    refused(estate, trade([token("42", `0x${"ce".repeat(32)}`)], [to(mana(PRICE), ACCOUNT)]));
    refused(estate, listed());
    refused(listing, trade([token("42", fingerprint)], [to(mana(PRICE), ACCOUNT)]));
  });

  it("refuses another marketplace, chain or schema", () => {
    const other = listed();
    other.domain.verifyingContract = ATTACKER;
    refused(listing, other);
    const chain = listed();
    chain.domain.salt = `0x${CHAIN.AMOY.toString(16).padStart(64, "0")}`;
    refused(listing, chain);
    const named = listed();
    named.domain.name = "Something Else";
    refused(listing, named);
    const schema = listed();
    schema.types.Asset = schema.types.Asset.slice(0, 4);
    refused(listing, schema);
    const extraType = listed();
    extraType.types.Extra = [{ name: "x", type: "uint256" }];
    refused(listing, extraType);
    const chainField = listed();
    chainField.domain.chainId = String(CHAIN_ID);
    refused(listing, chainField);
    const domainType = listed();
    domainType.types.EIP712Domain = domainType.types.EIP712Domain.slice(0, 3);
    refused(listing, domainType);
    const noDomainType = listed();
    delete noDomainType.types.EIP712Domain;
    ok(listing, noDomainType);
  });

  it("accepts the older marketplaces deployed on the chain", () => {
    for (const venue of deployedOffChainMarketplaces(CHAIN_ID)) {
      const typed = listed();
      typed.domain = { name: venue.name, version: venue.version, verifyingContract: venue.address, salt: SALT };
      ok(listing, typed);
    }
  });

  it("binds a creator's primary sale: the item, its uses, the USD price and the chosen beneficiary", () => {
    const primary: ListingIntent = {
      ...listing,
      asset: { kind: "item", contract: COLLECTION, itemId: 7n },
      price: { kind: "usdPegged", wei: 5n * 10n ** 18n },
      beneficiary: FRIEND,
      uses: 100,
    };
    const typed = (over: Partial<Json> = {}, received = [to(mana(5n * 10n ** 18n, "2"), FRIEND)], sent = [item()]) => trade(sent, received, { uses: "100", ...over });
    ok(primary, typed());
    refused(primary, typed({ uses: "101" }));
    refused(primary, typed({}, [to(mana(5n * 10n ** 18n, "2"), ACCOUNT)]));
    refused(primary, typed({}, [to(mana(5n * 10n ** 18n, "1"), FRIEND)]));
    refused(primary, typed({}, undefined, [item("8")]));
    refused(primary, typed({}, undefined, [token("7")]));
  });

  it("binds a free item to nothing paid, to nobody", () => {
    const free: ListingIntent = { ...listing, asset: { kind: "item", contract: COLLECTION, itemId: 7n }, price: { kind: "free" }, uses: 10 };
    const zero = "0x0000000000000000000000000000000000000000";
    ok(free, trade([item()], [to(mana(0n), zero)], { uses: "10" }));
    refused(free, trade([item()], [to(mana(1n), zero)], { uses: "10" }));
    refused(free, trade([item()], [to(mana(0n), ATTACKER)], { uses: "10" }));
  });
});

describe("a bid", () => {
  it("signs exactly the confirmed MANA for the confirmed token, to the account", () => {
    ok(bid, bidded());
  });

  it("refuses more MANA, another token, or the token sent to someone else", () => {
    refused(bid, trade([mana(PRICE + 1n)], [to(token(), ACCOUNT)]));
    refused(bid, trade([mana(PRICE)], [to(token("43"), ACCOUNT)]));
    refused(bid, trade([mana(PRICE)], [to(token(), ATTACKER)]));
    refused(bid, trade([mana(PRICE), token()], [to(token(), ACCOUNT)]));
    refused(bid, trade([mana(PRICE)], [to(token(), ACCOUNT)], { uses: "2" }));
  });

  it("is not a listing, and a listing is not a bid", () => {
    refused(bid, listed());
    refused(listing, bidded());
  });
});

describe("a transfer", () => {
  const ERC721 = parseAbi([
    "function transferFrom(address from, address to, uint256 tokenId)",
    "function safeTransferFrom(address from, address to, uint256 tokenId)",
  ]);
  const transfer: TransferIntent = { kind: "transfer", account: ACCOUNT, chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n, to: FRIEND, call: "safeTransferFrom" };
  const call = (from = ACCOUNT, recipient = FRIEND, tokenId = 42n, functionName: TransferIntent["call"] = "safeTransferFrom") =>
    encodeFunctionData({ abi: ERC721, functionName, args: [from as `0x${string}`, recipient as `0x${string}`, tokenId] });
  const metaTx = (data: string, opts: { field?: string; contract?: string; from?: string; salt?: string } = {}): Json => ({
    types: {
      EIP712Domain: TYPES.EIP712Domain,
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: opts.field ?? "functionSignature", type: "bytes" },
      ],
    },
    domain: { name: "Decentraland Collection", version: "2", verifyingContract: opts.contract ?? COLLECTION, salt: opts.salt ?? SALT },
    primaryType: "MetaTransaction",
    message: { nonce: "3", from: opts.from ?? ACCOUNT, [opts.field ?? "functionSignature"]: data },
  });

  it("signs exactly the confirmed token to the confirmed recipient", () => {
    ok(transfer, metaTx(call()));
    // The domain's type left out, for the wallet to derive.
    const { EIP712Domain: _declared, ...derived } = metaTx(call()).types;
    ok(transfer, { ...metaTx(call()), types: derived });
  });

  it("is read as the collection's own meta-transaction, as the purchases' and grants' are", () => {
    const typed = metaTx(call());
    // A collection takes its call under `functionSignature`; `functionData` is a marketplace's.
    expect(reason(transfer, metaTx(call(), { field: "functionData" }))).toBe("types");
    expect(reason(transfer, { ...typed, domain: { ...typed.domain, name: "Decentraland Collection V3" } })).toBe("domain");
    expect(reason(transfer, { ...typed, domain: { ...typed.domain, version: "1" } })).toBe("domain");
    expect(reason(transfer, { ...typed, types: { ...typed.types, Other: [{ name: "a", type: "uint256" }] } })).toBe("types");
    expect(reason(transfer, { ...typed, types: { ...typed.types, EIP712Domain: typed.types.EIP712Domain.slice(0, 3) } })).toBe("types");
    expect(reason(transfer, { ...typed, message: { ...typed.message, extra: "1" } })).toBe("message");
    expect(reason(transfer, { ...typed, message: { ...typed.message, nonce: (2n ** 256n).toString() } })).toBe("message");
    expect(reason({ ...transfer, contract: "not-an-address" }, typed)).toBe("intent");
  });

  it("refuses another recipient, token, sender, collection or chain", () => {
    refused(transfer, metaTx(call(ACCOUNT, ATTACKER)));
    refused(transfer, metaTx(call(ACCOUNT, FRIEND, 43n)));
    refused(transfer, metaTx(call(ATTACKER, FRIEND)));
    refused(transfer, metaTx(call(), { from: ATTACKER }));
    refused(transfer, metaTx(call(), { contract: ATTACKER }));
    refused(transfer, metaTx(call(), { salt: `0x${CHAIN.AMOY.toString(16).padStart(64, "0")}` }));
  });

  it("signs the confirmed call and not the other one, which is as long and names the same", () => {
    const plain: TransferIntent = { ...transfer, call: "transferFrom" };
    const plainCall = call(ACCOUNT, FRIEND, 42n, "transferFrom");
    expect(plainCall).toHaveLength(call().length);
    refused(transfer, metaTx(plainCall));
    ok(plain, metaTx(plainCall));
    refused(plain, metaTx(call()));
  });

  it("refuses data beside the call, trailing bytes and a second call field", () => {
    const WITH_DATA = parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)"]);
    for (const data of ["0x", "0x01"] as const) refused(transfer, metaTx(encodeFunctionData({ abi: WITH_DATA, functionName: "safeTransferFrom", args: [ACCOUNT, FRIEND, 42n, data] })));
    refused(transfer, metaTx(`${call()}00`));
    // Both call fields, the confirmed call in either: the other one could be the one signed.
    for (const [confirmedIn, otherIn] of [
      ["functionSignature", "functionData"],
      ["functionData", "functionSignature"],
    ] as const) {
      const both = metaTx(call(), { field: confirmedIn });
      (both.message as Record<string, string>)[otherIn] = call(ACCOUNT, ATTACKER);
      refused(transfer, both);
    }
  });

  it("never signs a batch: an intent names one token", () => {
    const BATCHES = parseAbi([
      "function batchTransferFrom(address from, address to, uint256[] tokenIds)",
      "function safeBatchTransferFrom(address from, address to, uint256[] tokenIds, bytes data)",
    ]);
    refused(transfer, metaTx(encodeFunctionData({ abi: BATCHES, functionName: "batchTransferFrom", args: [ACCOUNT, FRIEND, [42n]] })));
    refused(transfer, metaTx(encodeFunctionData({ abi: BATCHES, functionName: "safeBatchTransferFrom", args: [ACCOUNT, FRIEND, [42n], "0x"] })));
  });

  it("is not a trade", () => {
    refused(transfer, listed());
    refused(listing, metaTx(call()));
  });
});

describe("an older venue's order, bid or purchase", () => {
  // MarketplaceV2's createOrder, BidV2's placeBid (each overload), and MarketplaceV2's executeOrder and safeExecuteOrder: a
  // listing, a bid and a purchase no intent describes.
  const LEGACY = parseAbi([
    "function createOrder(address nftAddress, uint256 assetId, uint256 priceInWei, uint256 expiresAt)",
    "function createOrder(uint256 assetId, uint256 priceInWei, uint256 expiresAt)",
    "function placeBid(address tokenAddress, uint256 tokenId, uint256 price, uint256 duration)",
    "function placeBid(address tokenAddress, uint256 tokenId, uint256 price, uint256 duration, bytes fingerprint)",
    "function executeOrder(address nftAddress, uint256 assetId, uint256 price)",
    "function safeExecuteOrder(address nftAddress, uint256 assetId, uint256 price, bytes fingerprint)",
  ]);
  const calls = [
    encodeFunctionData({ abi: LEGACY, functionName: "createOrder", args: [COLLECTION, 42n, 10n ** 18n, 1n] }),
    encodeFunctionData({ abi: LEGACY, functionName: "createOrder", args: [42n, 10n ** 18n, 1n] }),
    encodeFunctionData({ abi: LEGACY, functionName: "placeBid", args: [COLLECTION, 42n, 10n ** 18n, 1n] }),
    encodeFunctionData({ abi: LEGACY, functionName: "placeBid", args: [COLLECTION, 42n, 10n ** 18n, 1n, "0x"] }),
    encodeFunctionData({ abi: LEGACY, functionName: "executeOrder", args: [COLLECTION, 42n, 10n ** 18n] }),
    encodeFunctionData({ abi: LEGACY, functionName: "safeExecuteOrder", args: [COLLECTION, 42n, 10n ** 18n, "0x"] }),
  ];

  it("is bound, in either call field, and no intent signs it", () => {
    expect(calls.map((call) => call.slice(0, 10))).toEqual(["0x6f652e1a", "0xa1ba444d", "0x81281be8", "0xac063725", "0xae7b0333", "0x9b214f77"]);
    const transfer: TransferIntent = { kind: "transfer", account: ACCOUNT, chainId: CHAIN_ID, contract: COLLECTION, tokenId: 42n, to: FRIEND, call: "safeTransferFrom" };
    for (const call of calls) {
      for (const field of ["functionData", "functionSignature"]) {
        const typed = { primaryType: "MetaTransaction", message: { [field]: call } };
        expect(boundKind(typed)).toBe("legacy");
        refused(listing, typed);
        refused(transfer, typed);
      }
    }
  });
});

describe("boundKind", () => {
  it("names a trade, an NFT transfer and a purchase, and nothing else", () => {
    expect(boundKind(listed())).toBe("trade");
    const transfer = encodeFunctionData({
      abi: parseAbi(["function transferFrom(address from, address to, uint256 tokenId)"]),
      functionName: "transferFrom",
      args: [ACCOUNT, FRIEND, 1n],
    });
    expect(boundKind({ primaryType: "MetaTransaction", message: { functionData: transfer } })).toBe("transfer");
    expect(boundKind({ primaryType: "MetaTransaction", message: { functionSignature: transfer } })).toBe("transfer");
    const safe = encodeFunctionData({
      abi: parseAbi(["function safeTransferFrom(address from, address to, uint256 tokenId)"]),
      functionName: "safeTransferFrom",
      args: [ACCOUNT, FRIEND, 1n],
    });
    expect(boundKind({ primaryType: "MetaTransaction", message: { functionData: safe } })).toBe("transfer");
    for (const batch of [
      encodeFunctionData({ abi: parseAbi(["function batchTransferFrom(address from, address to, uint256[] tokenIds)"]), functionName: "batchTransferFrom", args: [ACCOUNT, FRIEND, [1n]] }),
      encodeFunctionData({
        abi: parseAbi(["function safeBatchTransferFrom(address from, address to, uint256[] tokenIds, bytes data)"]),
        functionName: "safeBatchTransferFrom",
        args: [ACCOUNT, FRIEND, [1n], "0x"],
      }),
    ]) {
      expect(boundKind({ primaryType: "MetaTransaction", message: { functionSignature: batch } })).toBe("transfer");
    }
    const approve = encodeFunctionData({ abi: parseAbi(["function approve(address spender, uint256 amount)"]), functionName: "approve", args: [FRIEND, 1n] });
    expect(boundKind({ primaryType: "MetaTransaction", message: { functionData: approve } })).toBeNull();
    expect(boundKind({ primaryType: "Coupon", message: {} })).toBeNull();
    expect(boundKind(null)).toBeNull();
  });
});

describe("an operator grant", () => {
  const GRANTS = parseAbi(["function setApprovalForAll(address operator, bool approved)"]);
  const grant: OperatorGrantIntent = { kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN_ID, registry: COLLECTION, operator: MARKET.address };
  const call = (operator: string = MARKET.address, approved = true) => encodeFunctionData({ abi: GRANTS, functionName: "setApprovalForAll", args: [operator as `0x${string}`, approved] });
  /** The grant's meta-transaction as the Shop's sender hands it to the wallet: through JSON, with its domain declared. */
  const granted = (
    data: string = call(),
    o: { domain?: Partial<Json>; from?: string; field?: string; nonce?: unknown; types?: Json; extra?: Json } = {},
  ): Json => {
    const field = o.field ?? "functionSignature";
    return JSON.parse(
      JSON.stringify({
        types: o.types ?? {
          EIP712Domain: TYPES.EIP712Domain,
          MetaTransaction: [
            { name: "nonce", type: "uint256" },
            { name: "from", type: "address" },
            { name: field, type: "bytes" },
          ],
        },
        domain: { name: "Decentraland Collection", version: "2", verifyingContract: COLLECTION, salt: SALT, ...o.domain },
        primaryType: "MetaTransaction",
        message: { nonce: o.nonce ?? "3", from: o.from ?? ACCOUNT, [field]: data, ...o.extra },
      }),
    );
  };

  it("is signed only for the confirmed collection, to the confirmed marketplace, by the account", () => {
    ok(grant, granted());
    // A nonce written as a number, the account in any case.
    ok(grant, granted(call(), { nonce: 3, from: ACCOUNT.toUpperCase().replace("0X", "0x") }));
    // An offer signed on an older marketplace is accepted there, so that one is granted when the screen confirmed it.
    const older = deployedOffChainMarketplaces(CHAIN_ID).find((m) => m.address !== MARKET.address)!;
    ok({ ...grant, operator: older.address }, granted(call(older.address)));
  });

  it("is refused for anything else", () => {
    const older = deployedOffChainMarketplaces(CHAIN_ID).find((m) => m.address !== MARKET.address)!;
    expect(reason(grant, granted(call(ATTACKER)))).toBe("call");
    expect(reason(grant, granted(call(older.address)))).toBe("call");
    expect(reason(grant, granted(call(MARKET.address, false)))).toBe("kind");
    expect(reason(grant, granted(`${call()}00`))).toBe("call");
    expect(reason(grant, granted(call(), { from: ATTACKER }))).toBe("from");
    expect(reason(grant, granted(call(), { domain: { verifyingContract: ATTACKER } }))).toBe("domain");
    expect(reason(grant, granted(call(), { domain: { name: "Decentraland Collection V3" } }))).toBe("domain");
    expect(reason(grant, granted(call(), { domain: { version: "1" } }))).toBe("domain");
    expect(reason(grant, granted(call(), { domain: { salt: `0x${CHAIN.AMOY.toString(16).padStart(64, "0")}` } }))).toBe("domain");
    expect(reason(grant, granted(call(), { domain: { chainId: CHAIN_ID } }))).toBe("domain");
    // The marketplace signs its own meta-transactions under `functionData`; a collection's are `functionSignature`.
    expect(reason(grant, granted(call(), { field: "functionData" }))).toBe("types");
    expect(reason(grant, granted(call(), { extra: { functionData: call() } }))).toBe("message");
    expect(reason(grant, granted(call(), { nonce: "-1" }))).toBe("message");
    expect(reason(grant, granted(call(), { nonce: (2n ** 256n).toString() }))).toBe("message");
    expect(reason(grant, granted(call(), { nonce: (2n ** 256n - 1n).toString() }))).toBeNull();
    const { EIP712Domain: _declared, ...undeclared } = granted().types;
    expect(reason(grant, granted(call(), { types: undeclared }))).toBe("types");
    const types = granted().types;
    expect(reason(grant, granted(call(), { types: { ...types, Other: [{ name: "a", type: "uint256" }] } }))).toBe("types");
    expect(reason(grant, granted(call(), { types: { ...types, EIP712Domain: types.EIP712Domain.slice(0, 3) } }))).toBe("types");
    expect(reason(grant, listed())).toBe("kind");
  });

  it("is refused when the intent itself names no marketplace of the chain, a chain off Polygon or no collection", () => {
    expect(reason({ ...grant, operator: ATTACKER }, granted(call(ATTACKER)))).toBe("intent");
    expect(reason({ ...grant, operator: deployedOffChainMarketplaces(CHAIN.ETHEREUM)[0]!.address }, granted())).toBe("intent");
    expect(reason({ ...grant, chainId: CHAIN.ETHEREUM }, granted())).toBe("intent");
    expect(reason({ ...grant, registry: "not-an-address" }, granted())).toBe("intent");
  });

  it("is bound whatever its call says, but for an exact revocation", () => {
    for (const field of ["functionSignature", "functionData"]) {
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: call() } })).toBe("grant");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: call(ATTACKER, false) } })).toBeNull();
      // Trailing bytes, a dirty address word or a boolean word that isn't false are not a revocation.
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: `${call(ATTACKER, false)}00` } })).toBe("grant");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: `0xa22cb465${"ff".repeat(12)}${ATTACKER.slice(2)}${"0".repeat(64)}` } })).toBe("grant");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: `0xa22cb465${"0".repeat(24)}${ATTACKER.slice(2)}${"0".repeat(63)}2` } })).toBe("grant");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: "0xa22cb465" } })).toBe("grant");
    }
    // A revocation under one field doesn't hide a grant under the other.
    expect(boundKind({ primaryType: "MetaTransaction", message: { functionSignature: call(ATTACKER, false), functionData: call() } })).toBe("grant");
  });
});

describe("a trade's cancellation", () => {
  const older = deployedOffChainMarketplaces(CHAIN_ID).find((m) => m.address !== MARKET.address)!;
  /** An offer as `cancelSignature` takes it: the account's MANA for one token, the token to the account. */
  const offer = (over: Partial<OnChainTrade> = {}, checks: Partial<OnChainTrade["checks"]> = {}): OnChainTrade => ({
    signer: ACCOUNT,
    signature: `0x${"ab".repeat(65)}`,
    checks: {
      uses: 1n,
      expiration: BigInt(EXPIRES_S),
      effective: 0n,
      salt: `0x${"5a".repeat(32)}`,
      contractSignatureIndex: 0n,
      signerSignatureIndex: 0n,
      allowedRoot: `0x${"0".repeat(64)}`,
      allowedProof: [],
      externalChecks: [],
      ...checks,
    },
    sent: [{ assetType: 1n, contractAddress: MANA as `0x${string}`, value: PRICE, beneficiary: `0x${"0".repeat(40)}`, extra: "0x" }],
    received: [{ assetType: 3n, contractAddress: COLLECTION as `0x${string}`, value: 42n, beneficiary: ACCOUNT, extra: "0x" }],
    ...over,
  });
  const cancel: TradeCancelIntent = { kind: "tradeCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: MARKET.address, trade: offer() };
  const call = (trades: readonly OnChainTrade[] = [offer()]) => encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [trades] });
  /** The cancellation's meta-transaction as the Shop's and the creators' senders hand it to the wallet: through JSON, with its domain declared. */
  const cancelled = (
    data: string = call(),
    o: { venue?: { address: string; name: string; version: string }; domain?: Partial<Json>; from?: string; field?: string; nonce?: unknown; types?: Json; extra?: Json } = {},
  ): Json => {
    const field = o.field ?? "functionData";
    const venue = o.venue ?? MARKET;
    return JSON.parse(
      JSON.stringify({
        types: o.types ?? {
          EIP712Domain: TYPES.EIP712Domain,
          MetaTransaction: [
            { name: "nonce", type: "uint256" },
            { name: "from", type: "address" },
            { name: field, type: "bytes" },
          ],
        },
        domain: { name: venue.name, version: venue.version, verifyingContract: venue.address, salt: SALT, ...o.domain },
        primaryType: "MetaTransaction",
        message: { nonce: o.nonce ?? "3", from: o.from ?? ACCOUNT, [field]: data, ...o.extra },
      }),
    );
  };

  it("is signed only for the confirmed trade, on the marketplace it was signed for, by its signer", () => {
    ok(cancel, cancelled());
    ok(cancel, cancelled(call(), { nonce: 3, from: ACCOUNT.toUpperCase().replace("0X", "0x") }));
    // An offer stays on the marketplace it was signed for: that one cancels it.
    ok({ ...cancel, venue: older.address }, cancelled(call(), { venue: older }));
    // A listing is a trade too.
    const listing = offer({
      sent: [{ assetType: 3n, contractAddress: COLLECTION as `0x${string}`, value: 42n, beneficiary: `0x${"0".repeat(40)}`, extra: "0x" }],
      received: [{ assetType: 1n, contractAddress: MANA as `0x${string}`, value: PRICE, beneficiary: ACCOUNT, extra: "0x" }],
    });
    ok({ ...cancel, trade: listing }, cancelled(call([listing])));
  });

  it("is refused for another trade, a second one, or none", () => {
    // The same visible terms under another signature or salt are another trade.
    expect(reason(cancel, cancelled(call([offer({ signature: `0x${"cd".repeat(65)}` })])))).toBe("call");
    expect(reason(cancel, cancelled(call([offer({}, { salt: `0x${"6b".repeat(32)}` })])))).toBe("call");
    expect(reason(cancel, cancelled(call([offer({}, { expiration: BigInt(EXPIRES_S) + 1n })])))).toBe("call");
    expect(reason(cancel, cancelled(call([offer(), offer()])))).toBe("call");
    expect(reason(cancel, cancelled(call([])))).toBe("call");
    expect(reason(cancel, cancelled(`${call()}00`))).toBe("call");
  });

  it("is refused anywhere but on the confirmed marketplace, as its meta-transaction", () => {
    expect(reason(cancel, cancelled(call(), { venue: older }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { verifyingContract: ATTACKER } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { version: "9" } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { salt: `0x${CHAIN.AMOY.toString(16).padStart(64, "0")}` } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { from: ATTACKER }))).toBe("from");
    // The marketplace signs its own meta-transactions under `functionData`; a collection's are `functionSignature`.
    expect(reason(cancel, cancelled(call(), { field: "functionSignature" }))).toBe("types");
    expect(reason(cancel, cancelled(call(), { extra: { functionSignature: call() } }))).toBe("message");
    expect(reason(cancel, cancelled(call(), { nonce: (2n ** 256n).toString() }))).toBe("message");
    const { EIP712Domain: _declared, ...undeclared } = cancelled().types;
    expect(reason(cancel, cancelled(call(), { types: undeclared }))).toBe("types");
    expect(reason(cancel, listed())).toBe("kind");
  });

  it("is refused when the intent itself names no marketplace of a Polygon chain, or another signer", () => {
    expect(reason({ ...cancel, venue: ATTACKER }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, venue: deployedOffChainMarketplaces(CHAIN.ETHEREUM)[0]!.address }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, chainId: CHAIN.ETHEREUM, venue: deployedOffChainMarketplaces(CHAIN.ETHEREUM)[0]!.address }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, trade: offer({ signer: FRIEND as `0x${string}` }) }, cancelled(call([offer({ signer: FRIEND as `0x${string}` })])))).toBe("intent");
    expect(reason({ ...cancel, trade: offer({ signer: "0x1234" as `0x${string}` }) }, cancelled())).toBe("intent");
  });

  it("is no other intent's, and no other intent is it", () => {
    const grant: OperatorGrantIntent = { kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN_ID, registry: COLLECTION, operator: MARKET.address };
    expect(reason(grant, cancelled())).toBe("kind");
    const bid: BidIntent = { kind: "bid", account: ACCOUNT, chainId: CHAIN_ID, asset: { kind: "token", contract: COLLECTION, tokenId: 42n }, priceWei: PRICE, expiresAtMs: EXPIRES_MS };
    expect(reason(bid, cancelled())).toBe("kind");
    expect(reason(cancel, bidded())).toBe("kind");
  });

  it("is bound by its selector in either call field, whatever the contract, and a discount's end is not", () => {
    expect(call().slice(0, 10)).toBe("0x6f773280");
    for (const field of ["functionSignature", "functionData"]) {
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: call() } })).toBe("cancel");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: call([]) } })).toBe("cancel");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: "0x6f773280" } })).toBe("cancel");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: encodeFunctionData({ abi: COUPON_MANAGER_ABI, functionName: "cancelSignature", args: [[]] }) } })).toBeNull();
    }
  });
});

describe("an on-chain order's cancellation", () => {
  const BOOKS = [
    { address: "0x480a0f4e360e8964e68858dd231c2922f1df45ef", name: "Decentraland Marketplace", version: "2" },
    { address: "0x02080031b45a3c67d338dd4a2cc309d28756a160", name: "Decentraland Marketplace", version: "1" },
  ] as const;
  const [BOOK, FIRST] = BOOKS;
  const cancel: OrderCancelIntent = { kind: "orderCancel", account: ACCOUNT, chainId: CHAIN_ID, venue: BOOK.address, contract: COLLECTION, tokenId: 42n };
  const call = (tokenId = 42n, contract: string = COLLECTION) => encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [contract as `0x${string}`, tokenId] });
  const cancelled = (data: string = call(), o: { book?: { address: string; name: string; version: string }; domain?: Json; from?: string; field?: string; extra?: Json; types?: Json } = {}): Json => {
    const field = o.field ?? "functionSignature";
    const book = o.book ?? BOOK;
    return {
      types: o.types ?? {
        EIP712Domain: TYPES.EIP712Domain,
        MetaTransaction: [
          { name: "nonce", type: "uint256" },
          { name: "from", type: "address" },
          { name: field, type: "bytes" },
        ],
      },
      domain: { name: book.name, version: book.version, verifyingContract: book.address, salt: SALT, ...o.domain },
      primaryType: "MetaTransaction",
      message: { nonce: "3", from: o.from ?? ACCOUNT, [field]: data, ...o.extra },
    };
  };

  it("is signed only for the confirmed token, on the confirmed book, under that book's own domain", () => {
    for (const book of BOOKS) ok({ ...cancel, venue: book.address }, cancelled(call(), { book }));
    ok({ ...cancel, contract: COLLECTION.toUpperCase().replace("0X", "0x") }, cancelled());
  });

  it("is refused for another token, another collection, another call, or anything after the call", () => {
    expect(reason(cancel, cancelled(call(43n)))).toBe("call");
    expect(reason(cancel, cancelled(call(42n, ATTACKER)))).toBe("call");
    expect(reason(cancel, cancelled(`${call()}00`))).toBe("call");
    expect(reason(cancel, cancelled(call().slice(0, -2)))).toBe("call");
    const create = encodeFunctionData({ abi: parseAbi(["function createOrder(address nftAddress, uint256 assetId, uint256 priceInWei, uint256 expiresAt)"]), args: [COLLECTION, 42n, 1n, 1n] });
    expect(reason(cancel, cancelled(create))).toBe("kind");
  });

  it("is refused anywhere but on the confirmed book, as its meta-transaction", () => {
    expect(reason(cancel, cancelled(call(), { book: FIRST }))).toBe("domain");
    expect(reason({ ...cancel, venue: FIRST.address }, cancelled(call(), { book: { ...FIRST, version: "2" } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { name: "Decentraland Bid" } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { verifyingContract: ATTACKER } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { domain: { salt: `0x${CHAIN.AMOY.toString(16).padStart(64, "0")}` } }))).toBe("domain");
    expect(reason(cancel, cancelled(call(), { from: ATTACKER }))).toBe("from");
    expect(reason(cancel, cancelled(call(), { field: "functionData" }))).toBe("types");
    expect(reason(cancel, cancelled(call(), { extra: { functionData: call() } }))).toBe("message");
    const { EIP712Domain: _declared, ...undeclared } = cancelled().types;
    expect(reason(cancel, cancelled(call(), { types: undeclared }))).toBe("types");
  });

  it("is refused when the intent itself names no order book of a Polygon chain, or no collection", () => {
    expect(reason({ ...cancel, venue: MARKET.address }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, venue: ATTACKER }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, chainId: CHAIN.ETHEREUM, venue: "0x8e5660b4ab70168b5a6feea0e0315cb49c8cd539" }, cancelled())).toBe("venue");
    expect(reason({ ...cancel, contract: "0x1234" }, cancelled())).toBe("intent");
  });

  it("is no other intent's, and is bound by its selector in either call field, whatever the contract", () => {
    const grant: OperatorGrantIntent = { kind: "operatorGrant", account: ACCOUNT, chainId: CHAIN_ID, registry: COLLECTION, operator: MARKET.address };
    expect(reason(grant, cancelled())).toBe("kind");
    expect(reason(cancel, listed())).toBe("kind");
    expect(call().slice(0, 10)).toBe("0x6a206137");
    for (const field of ["functionSignature", "functionData"]) {
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: call() } })).toBe("orderCancel");
      expect(boundKind({ primaryType: "MetaTransaction", message: { [field]: "0x6a206137" } })).toBe("orderCancel");
    }
  });
});

describe("an offer's acceptance", () => {
  const older = deployedOffChainMarketplaces(CHAIN_ID).find((m) => m.address !== MARKET.address)!;
  const mana = { assetType: 1n, contractAddress: MANA as `0x${string}`, value: PRICE, beneficiary: ACCOUNT, extra: "0x" } as const;
  const token = { assetType: 3n, contractAddress: COLLECTION as `0x${string}`, value: 42n, beneficiary: FRIEND, extra: "0x" } as const;
  /** The bidder's offer as `accept` takes it: its MANA to the account, for the account's token. */
  const offer = (over: Partial<OnChainTrade> = {}, checks: Partial<OnChainTrade["checks"]> = {}): OnChainTrade => ({
    signer: FRIEND,
    signature: `0x${"ab".repeat(65)}`,
    checks: {
      uses: 1n,
      expiration: BigInt(EXPIRES_S),
      effective: 0n,
      salt: `0x${"5a".repeat(32)}`,
      contractSignatureIndex: 0n,
      signerSignatureIndex: 0n,
      allowedRoot: `0x${"0".repeat(64)}`,
      allowedProof: [],
      externalChecks: [],
      ...checks,
    },
    sent: [mana],
    received: [token],
    ...over,
  });
  const intentOf = (t: OnChainTrade = offer()): OfferAcceptIntent => ({ kind: "offerAccept", account: ACCOUNT, chainId: CHAIN_ID, venue: MARKET.address, trade: t });
  const call = (trades: readonly OnChainTrade[] = [offer()]) => encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [trades] });
  const accepted = (data: string = call(), venue: { address: string; name: string; version: string } = MARKET, from = ACCOUNT): Json => ({
    types: {
      EIP712Domain: TYPES.EIP712Domain,
      MetaTransaction: [
        { name: "nonce", type: "uint256" },
        { name: "from", type: "address" },
        { name: "functionData", type: "bytes" },
      ],
    },
    domain: { name: venue.name, version: venue.version, verifyingContract: venue.address, salt: SALT },
    primaryType: "MetaTransaction",
    message: { nonce: "3", from, functionData: data },
  });

  it("is signed only for the confirmed offer, on the marketplace it was signed for", () => {
    ok(intentOf(), accepted());
    ok({ ...intentOf(), venue: older.address }, accepted(call(), older));
    // The marketplace gives the token to the signer when the offer names nobody.
    const unnamed = offer({ received: [{ ...token, beneficiary: `0x${"0".repeat(40)}` }] });
    ok(intentOf(unnamed), accepted(call([unnamed])));
  });

  it("is refused for another offer, a second one, trailing data, another venue or another account", () => {
    expect(reason(intentOf(), accepted(call([offer({ signature: `0x${"cd".repeat(65)}` })])))).toBe("call");
    expect(reason(intentOf(), accepted(call([offer({}, { salt: `0x${"6b".repeat(32)}` })])))).toBe("call");
    expect(reason(intentOf(), accepted(call([offer({ sent: [{ ...mana, value: PRICE - 1n }] })])))).toBe("call");
    expect(reason(intentOf(), accepted(call([offer(), offer()])))).toBe("call");
    expect(reason(intentOf(), accepted(`${call()}00`))).toBe("call");
    expect(reason(intentOf(), accepted(call(), older))).toBe("domain");
    expect(reason(intentOf(), accepted(call(), MARKET, ATTACKER))).toBe("from");
    expect(reason({ ...intentOf(), venue: ATTACKER }, accepted())).toBe("venue");
    expect(reason({ ...intentOf(), chainId: CHAIN.ETHEREUM }, accepted())).toBe("venue");
  });

  it("is refused for the same offer taken with a coupon", () => {
    const coupon = { signature: "0x12", checks: offer().checks, couponAddress: ATTACKER, data: "0x", callerData: "0x" } as const;
    const data = encodeFunctionData({ abi: COUPON_MARKETPLACE_ABI, functionName: "acceptWithCoupon", args: [[offer()], [coupon]] } as never);
    expect(reason(intentOf(), accepted(data))).toBe("call");
  });

  it.each<[string, OnChainTrade, string]>([
    ["the account's own offer", offer({ signer: ACCOUNT }), "intent"],
    ["more than one use", offer({}, { uses: 2n }), "intent"],
    ["an allow list", offer({}, { allowedRoot: `0x${"11".repeat(32)}` }), "intent"],
    ["a proof", offer({}, { allowedProof: [`0x${"11".repeat(32)}`] }), "intent"],
    ["an external check", offer({}, { externalChecks: [{ contractAddress: ATTACKER, selector: "0x12345678", value: "0x", required: true }] }), "intent"],
    ["no MANA", offer({ sent: [{ ...mana, value: 0n }] }), "sent"],
    ["MANA priced in USD", offer({ sent: [{ ...mana, assetType: 2n }] }), "sent"],
    ["another ERC20", offer({ sent: [{ ...mana, contractAddress: ATTACKER }] }), "sent"],
    ["MANA paid to someone else", offer({ sent: [{ ...mana, beneficiary: ATTACKER }] }), "sent"],
    ["two payments", offer({ sent: [mana, mana] }), "sent"],
    ["nothing paid", offer({ sent: [] }), "sent"],
    ["a collection item", offer({ received: [{ ...token, assetType: 4n }] }), "received"],
    ["two tokens", offer({ received: [token, { ...token, value: 43n }] }), "received"],
    ["a token for someone other than the bidder", offer({ received: [{ ...token, beneficiary: ATTACKER }] }), "received"],
    ["a fingerprint", offer({ received: [{ ...token, extra: "0x12" }] }), "received"],
  ])("is refused for an offer with %s, even when the call is exactly it", (_, t, why) => {
    expect(reason(intentOf(t), accepted(call([t])))).toBe(why);
  });

  it("is never signed as a purchase, nor a cancellation as an acceptance", () => {
    expect(boundKind(accepted())).toBe("purchase");
    const cancel = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[offer()]] });
    expect(reason(intentOf(), accepted(cancel))).toBe("kind");
  });
});
