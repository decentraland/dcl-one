import { isDeepStrictEqual } from "node:util";
import {
  decodeFunctionData, encodeAbiParameters, encodeFunctionData, hashTypedData, keccak256, maxUint256, parseAbi, parseEther,
  toHex, verifyTypedData, zeroHash, type Hex,
} from "viem";
import { CALLS } from "./asked.mts";
import { AMOY_CREDITS_MANAGER } from "./contracts.mts";
import { AMOY } from "./places.mts";
import { TYPES } from "./staged.mts";
import { maskEnd, STORE } from "./stops.mts";
import { limits, requireAmoy as need, type Action } from "./amoy-limits.mts";
import type { Issued } from "./credits.mts";

export type Fields = Record<string, unknown>;
export type Asset = "mana" | "store" | "market" | "collection" | "credits";
export type Terms = {
  id: string; account: Hex; collection: Hex; items: string[];
  other: Hex; token: string; orderHash: Hex;
  nonces: Record<Asset, number>; marketIndex: number; signerIndex: number; otherIndex: number;
};
export const one = parseEther("1");
export const contracts = (t: Terms) => ({
  mana: AMOY.mana, store: STORE as Hex, market: AMOY.marketplace, credits: AMOY_CREDITS_MANAGER, collection: t.collection,
});
const salt = toHex(80002, { size: 32 });
const market = { name: AMOY.signsAs, version: "1.0.0", verifyingContract: AMOY.marketplace, salt };
const domainFields = [
  { name: "name", type: "string" }, { name: "version", type: "string" },
  { name: "verifyingContract", type: "address" }, { name: "salt", type: "bytes32" },
];
const execute = parseAbi([
  "function executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)",
  "function executeMetaTransaction(address,bytes,bytes)",
]);
export function same(actual: unknown, expected: unknown) {
  const clean = (x: unknown) => JSON.parse(JSON.stringify(x, (_, v) =>
    typeof v === "string" && /^0x[\da-f]+$/i.test(v) ? v.toLowerCase() : v));
  need(isDeepStrictEqual(clean(actual), clean(expected)));
}

export function target(action: Action): Asset {
  if (["store", "market", "revoke"].includes(action)) return "mana";
  if (["collection", "transfer"].includes(action)) return "collection";
  return action === "buy" ? "store" : action === "credits" ? "credits" : "market";
}

export function storeCall(t: Terms) {
  return encodeFunctionData({ abi: CALLS, functionName: "buy", args: [t.items.map(id =>
    ({ collection: t.collection, ids: [BigInt(id)], prices: [one], beneficiaries: [t.account] }))] });
}

// The three signature storage formats read by the Shop's tradeSignatureKeys.
export function cancellationKeys(t: Terms, input: Hex) {
  const { args } = decodeFunctionData({ abi: execute, data: input });
  const call = decodeFunctionData({ abi: CALLS, data: args[1] });
  need(call.functionName === "cancelSignature" && call.args[0].length === 1);
  const trade = call.args[0][0];
  const signature = keccak256(trade.signature);
  need(signature === t.orderHash);
  same(trade.signer, t.account);
  const bySigner = (key: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [trade.signer, key]));
  const digest = hashTypedData({ domain: market, types: TYPES, primaryType: "Trade", message: trade });
  return [signature, bySigner(signature), bySigner(digest)];
}

async function orderCall(t: Terms, action: Action, data: Hex, verify: typeof verifyTypedData) {
  const cancel = action === "remove" || action === "withdraw";
  const bid = action === "accept" || action === "withdraw";
  const call = decodeFunctionData({ abi: CALLS, data });
  need((call.functionName === "cancelSignature" || call.functionName === "accept") &&
    cancel === (call.functionName === "cancelSignature") && call.args[0].length === 1);
  const trade = call.args[0][0];
  const { signer, signature, checks, sent, received } = trade;
  const amount = t.id === "UC-15c" ? parseEther("1.5") : one;
  const money = { assetType: 1n, contractAddress: AMOY.mana, value: amount, extra: "0x" };
  const token = { assetType: 3n, contractAddress: t.collection, value: BigInt(t.token), extra: "0x" };
  const now = BigInt(Math.floor(Date.now() / 1000));
  need(keccak256(signature) === t.orderHash && signature.length === 132 && checks.uses === 1n &&
    checks.effective <= now && now < checks.expiration && checks.allowedRoot === zeroHash &&
    !checks.allowedProof.length && !checks.externalChecks.length && checks.contractSignatureIndex === BigInt(t.marketIndex) &&
    checks.signerSignatureIndex === BigInt(cancel ? t.signerIndex : t.otherIndex));
  same(signer, cancel ? t.account : t.other);
  need(sent.length === 1 && sent[0].assetType === (bid ? money : token).assetType &&
    sent[0].value === (bid ? money : token).value && sent[0].extra === "0x");
  same(sent[0].beneficiary, t.account);
  same(sent[0].contractAddress, (bid ? money : token).contractAddress);
  need(received.length === 1 && received[0].assetType === (bid ? token : money).assetType &&
    received[0].value === (bid ? token : money).value && received[0].extra === "0x");
  same(received[0].contractAddress, (bid ? token : money).contractAddress);
  same(received[0].beneficiary, signer);
  need(await verify({ address: signer, signature, domain: market, types: TYPES, primaryType: "Trade", message: trade }));
  return encodeFunctionData({ abi: CALLS, functionName: call.functionName, args: [[trade]] });
}

export async function exactCall(t: Terms, action: Action, data: Hex, credit?: Issued, verify = verifyTypedData) {
  switch (action) {
    case "store": case "market": case "revoke":
      return encodeFunctionData({ abi: CALLS, functionName: "approve",
        args: [action === "market" ? AMOY.marketplace : STORE, action === "revoke" ? 0n : maxUint256] });
    case "collection":
      return encodeFunctionData({ abi: CALLS, functionName: "setApprovalForAll", args: [AMOY.marketplace, true] });
    case "transfer":
      return encodeFunctionData({ abi: CALLS, functionName: "safeTransferFrom", args: [t.account, t.other, BigInt(t.token)] });
    case "buy": return storeCall(t);
    case "credits": {
      const decoded = decodeFunctionData({ abi: CALLS, data });
      need(credit && decoded.functionName === "useCredits");
      const { expiresAt, salt } = decoded.args[0].externalCall;
      const now = Math.floor(Date.now() / 1000);
      need(Math.abs(Number(expiresAt) - now - 86400) < 60 && salt !== zeroHash &&
        credit.expires > BigInt(now) && credit.expires <= BigInt(now + 600) && credit.most >= one * BigInt(t.items.length) && credit.most === credit.value);
      const buy = storeCall(t);
      return encodeFunctionData({ abi: CALLS, functionName: "useCredits", args: [{
        credits: [{ value: credit.value, expiresAt: credit.expires, salt: credit.salt as Hex }],
        creditsSignatures: [credit.signature as Hex], customExternalCallSignature: "0x",
        maxUncreditedValue: 0n, maxCreditedValue: credit.most,
        externalCall: { target: STORE, selector: buy.slice(0, 10) as Hex, data: ("0x" + buy.slice(10)) as Hex, expiresAt, salt },
      }] });
    }
    default: return orderCall(t, action, data, verify);
  }
}

export function draft(t: Terms, action: Action, effective: string, salt: string) {
  need(typeof effective === "string" && /^\d+$/.test(effective) && Math.abs(+effective - Date.now() / 1000) < 90 &&
    typeof salt === "string" && /^0x[a-f0-9]{64}$/.test(salt) && salt !== zeroHash);
  const bid = action === "offer";
  const expiration = maskEnd(bid ? 1 : 30);
  const amount = String(action === "reprice" ? parseEther("1.5") : one);
  const mana = { assetType: 1, contractAddress: AMOY.mana, amount, extra: "" };
  const nft = { assetType: 3, contractAddress: t.collection, tokenId: t.token, extra: "" };
  const checks = { uses: "1", expiration: String(expiration), effective, salt, contractSignatureIndex: String(t.marketIndex),
    signerSignatureIndex: String(t.signerIndex), allowedRoot: zeroHash, externalChecks: [] };
  const money = { assetType: "1", contractAddress: AMOY.mana, value: amount, extra: "0x" };
  const token = { assetType: "3", contractAddress: t.collection, value: t.token, extra: "0x" };
  const message = { checks, sent: [bid ? money : token], received: [{ ...(bid ? token : money), beneficiary: t.account }] };
  const typed = { domain: market, types: TYPES, primaryType: "Trade", message };
  function post(signature: Hex, times: Fields) {
    need(Number.isSafeInteger(times.expiration) && Number.isSafeInteger(times.effective) &&
      Math.floor(Number(times.expiration) / 1000) === expiration && Math.floor(Number(times.effective) / 1000) === +effective);
    return { signer: t.account, signature, chainId: 80002, network: "MATIC", type: bid ? "bid" : "public_nft_order",
      checks: { uses: 1, expiration: times.expiration, effective: times.effective, salt, contractSignatureIndex: t.marketIndex,
        signerSignatureIndex: t.signerIndex, allowedRoot: "0x", externalChecks: [] },
      sent: [bid ? mana : nft], received: [{ ...(bid ? nft : mana), beneficiary: t.account }] };
  }
  return { typed, post, times: { expiration: expiration * 1000, effective: +effective * 1000 } };
}

function publication(t: Terms, action: Action, typed: Fields) {
  const checks = (typed.message as Fields).checks as Record<string, string>;
  const expected = draft(t, action, checks.effective, checks.salt);
  same(typed, expected.typed);
  return (signature: Hex, body: Fields) => same(body, expected.post(signature, body.checks as Fields));
}

export function envelope(t: Terms, asset: Asset, data: Hex, declared: boolean) {
  const [name, version] = {
    mana: ["Decentraland MANA(PoS)", "1"], store: ["Decentraland Collection Store", "1"],
    collection: ["Decentraland Collection", "2"], market: [AMOY.signsAs, "1.0.0"], credits: ["Decentraland Credits", "1.0.0"],
  }[asset];
  const field = asset === "market" || asset === "credits" ? "functionData" : "functionSignature";
  return {
    domain: { name, version, salt, verifyingContract: contracts(t)[asset] }, primaryType: "MetaTransaction",
    types: { ...(declared ? { EIP712Domain: domainFields } : {}), MetaTransaction: [
      { name: "nonce", type: "uint256" }, { name: "from", type: "address" }, { name: field, type: "bytes" },
    ] },
    message: { from: t.account, nonce: String(t.nonces[asset]), [field]: data },
  };
}

export function relayData(from: Hex, data: Hex, signature: Hex, packed: boolean) {
  need(/^0x[\da-f]{128}(00|01|1b|1c)$/i.test(signature));
  const v = parseInt(signature.slice(-2), 16);
  const normalized = v < 27 ? v + 27 : v;
  const args = packed ? [from, data, (signature.slice(0, -2) + normalized.toString(16)) as Hex] as const
    : [from, data, signature.slice(0, 66) as Hex, ("0x" + signature.slice(66, 130)) as Hex, normalized] as const;
  return encodeFunctionData({ abi: execute, functionName: "executeMetaTransaction", args });
}

export async function judge(t: Terms, action: Action, body: Fields, session: string, credit?: Issued, verify = verifyTypedData) {
  const typed = body.typedData as Fields;
  need(session && limits[t.id].actions.includes(action));
  same(body, { kind: "typedData", from: t.account, token: session, chainId: 80002, typedData: typed });
  need(body.token === session);
  if (["offer", "list", "reprice"].includes(action)) return { publication: publication(t, action, typed) };
  const asset = target(action);
  const data = await exactCall(t, action, (typed.message as Fields).functionData as Hex, credit, verify);
  same(typed, envelope(t, asset, data, false));
  return { asset, data };
}
